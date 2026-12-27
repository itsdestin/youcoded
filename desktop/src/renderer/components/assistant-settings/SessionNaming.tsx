import { useCallback, useEffect, useRef, useState } from 'react';
import ModelPicker from '../model/ModelPicker';
import { AnchorTip, Button, CARD_LEVEL_1, ErrorState, LoadingState, SegmentedTabs } from '../ui';
import { namingApi, type NamingPreferences } from './naming-api';
import { useSettingsArrived } from '../../state/settings-arrived';

export default function SessionNaming() {
  const api = namingApi();
  const [value, setValue] = useState<NamingPreferences | null>(null);
  const [error, setError] = useState<string | null>(null);
  const savedRef = useRef<NamingPreferences | null>(null);
  const pendingRef = useRef<NamingPreferences | undefined>(undefined);
  const writingRef = useRef(false);
  const mountedRef = useRef(true);
  const [retryValue, setRetryValue] = useState<NamingPreferences | undefined>(undefined);
  useEffect(() => () => { mountedRef.current = false; }, []);
  const load = () => {
    setError(null);
    void api?.get()
      .then((v) => { savedRef.current = v; setValue(v); })
      .catch(() => setError('Session naming settings could not be loaded.'));
  };
  useEffect(load, [api]);
  useSettingsArrived(['chatNaming'], () => {
    // a choice on its way to being saved is the newer one
    if (writingRef.current || retryValue !== undefined) return;
    void api?.get().then((v) => { savedRef.current = v; setValue(v); }).catch(() => { /* benign: what is shown stays */ });
  });

  // Optimistic with no loading state (it flickered). A newer click wins over a failed request;
  // same queue as StepGuardRow.
  const drainWrites = useCallback(async () => {
    if (writingRef.current) return;
    writingRef.current = true;
    while (pendingRef.current !== undefined) {
      const next = pendingRef.current;
      pendingRef.current = undefined;
      const previous = savedRef.current;
      setValue(next); setError(null); setRetryValue(undefined);
      try {
        await api!.set(next);
        if (!mountedRef.current) return;
        savedRef.current = next;
      } catch (e) {
        if (!mountedRef.current) return;
        if (pendingRef.current !== undefined) { setValue(previous); continue; }
        setValue(previous); setRetryValue(next);
        setError(e instanceof Error ? e.message : 'Settings were not saved. Your previous setting is kept.');
        break;
      }
    }
    writingRef.current = false;
  }, [api]);

  if (!api) return null;
  if (!value) return error ? <ErrorState message={error} onRetry={load} /> : <LoadingState what="session naming" variant="inline" />;
  const update = (patch: Partial<NamingPreferences>) => {
    pendingRef.current = { ...value, ...patch };
    void drainWrites();
  };
  return <section className={`${CARD_LEVEL_1} px-3 py-2.5 space-y-2`} aria-label="Session naming">
    <div className="flex items-center gap-1"><h3 className="text-xs font-medium text-fg">Session naming</h3>
      <AnchorTip label="About session naming" title="Session naming"><div className="space-y-2 text-xs">
        <p>Basic is the default: it names the session from your first request, without using AI, and keeps that name.</p>
        <p>AI names the session after the first reply, adjusts it after the third, then checks again every 25 replies. Later changes happen only when the subject changes.</p>
        <p>Parts of the conversation are sent to the company that runs the naming model. Each check uses your plan’s allowance or costs money. If unavailable, the existing name stays; no other paid model is substituted.</p>
        <p>Names you choose stay unchanged. Off keeps existing names.</p>
      </div></AnchorTip></div>
    {error && <ErrorState message={error} onRetry={() => {
      if (retryValue) { pendingRef.current = retryValue; void drainWrites(); } else load();
    }} variant="inline" />}
    <div className="space-y-3">
    <SegmentedTabs aria-label="Automatic session naming" variant="nested" value={value.mode}
      tabs={[{ id: 'off', label: 'Off' }, { id: 'basic', label: 'Basic' }, { id: 'ai', label: 'AI' }]}
      onChange={(mode) => update({ mode: mode as NamingPreferences['mode'] })} />
    <p className="text-xs text-fg-2 leading-relaxed">{value.mode === 'off'
      ? 'Keeps existing names; you can still rename sessions.'
      : value.mode === 'basic'
        ? 'Keeps a short name from your first message. No AI needed.'
        : 'Uses AI to name the conversation and follow changes of subject.'}</p>
    {value.mode === 'ai' && <div className="space-y-3">
      <ModelSelection value={value} update={update} />
    </div>}
    </div>
  </section>;
}

function ModelSelection({ value, update }: { value: NamingPreferences; update: (p: Partial<NamingPreferences>) => void }) {
  // The default is the picker's own label.
  return <div className="space-y-2">
    <p className="text-xs font-medium text-fg">Naming model</p>
    <ModelPicker value={value.model} includeClaude={false} runsOn="host" /* the computer names the conversations */
      emptyLabel="Same as Conversation (default)"
      triggerClassName=""
      onSelect={(model) => update({ model })} />
    {value.model && <Button size="sm" variant="ghost" onClick={() => update({ model: null })}>Use conversation model instead</Button>}
  </div>;
}
