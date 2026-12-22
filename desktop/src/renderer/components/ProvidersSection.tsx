import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { deviceNoun } from '../platform';
import React from 'react';
import { Button, Callout, CARD_LEVEL_1, CARD_LEVEL_2, Chip, CloseButton, ErrorState, FieldError, FoldRow, TextInput, Toggle, TypeableSelect } from './ui';
import type { SelectOption } from './ui/Select';
import { DIRECT_PROVIDERS, isDirectProvider, isLocalEndpoint, type DirectProviderType, type ProviderStatus, type ProviderConfig, type ServiceEntry } from '../../shared/provider-types';
import { ScreenMark, useScreenOpen } from '../shoot-mode';


// Shared: the catalog (main) matches endpoints by the same rule, so form and picker agree.
import { sameEndpoint } from '../../shared/endpoint-address';
import { invalidateProviderTypeCache } from '../hooks/use-provider-type';

/** Pass-through that forgets the provider-type cache once a write succeeded. */
function afterWrite<T>(value: T): T {
  invalidateProviderTypeCache();
  return value;
}

// Error lines here receive phone refusals and Electron's IPC wrapper text verbatim.
import { plainMessage } from '../utils/ipc-error';

// Settings → Providers. ipcMain.handle rejects on a registry throw, but the remote WS resolves
// { ok:false, error }: the safe* helpers turn both into a throw. testConnection is the exception,
// since its { ok:false, message } is a result to show.

function errorMessageOf(v: unknown): string | null {
  if (v && typeof v === 'object' && (v as any).ok === false) {
    // A structured error object would stringify to "[object Object]".
    const err = (v as any).error;
    const msg = (v as any).message;
    if (typeof err === 'string') return err;
    if (typeof msg === 'string') return msg;
    return 'The provider request failed.';
  }
  return null;
}

async function normalize<T>(p: Promise<T>): Promise<T> {
  const res = await p;
  const err = errorMessageOf(res);
  if (err) throw new Error(err);
  return res;
}

const safeProviders = {
  list: (): Promise<ProviderStatus[]> =>
    normalize(window.claude.providers.list() as Promise<ProviderStatus[]>),
  // Each write changes which providers exist, so drop the provider-type cache
  // (hooks/use-provider-type.ts) on success, else a new provider's sessions need a reload.
  upsert: (config: Partial<ProviderConfig>): Promise<string> =>
    normalize(window.claude.providers.upsert(config)).then(afterWrite),
  remove: (id: string): Promise<unknown> =>
    normalize(window.claude.providers.remove(id)).then(afterWrite),
  setKey: (id: string, key: string): Promise<unknown> =>
    normalize(window.claude.providers.setKey(id, key)).then(afterWrite),
  // Never throws: a failed test is a real result.
  async test(id: string): Promise<{ ok: boolean; message: string }> {
    try {
      const res: any = await window.claude.providers.test(id);
      if (res && typeof res === 'object' && typeof res.message === 'string') {
        return { ok: !!res.ok, message: res.message };
      }
      const err = errorMessageOf(res);
      return { ok: false, message: err ?? 'Could not test this provider.' };
    } catch (e) {
      return { ok: false, message: plainMessage(e, 'Could not test this provider.') };
    }
  },
};

// Plain state word: no status glyphs (app UX rule).
function stateWord(p: ProviderStatus): string {
  if (p.type === 'local-engine') return p.ready ? 'Installed' : 'Not installed';
  // `ready` means signed in.
  if (p.type === 'chatgpt') return p.ready ? 'Signed in' : 'Not signed in';
  if (!p.enabled) return 'Disabled';
  if (p.ready) return 'Connected';
  // Not ready and enabled: the key is missing (keyless types are already ready).
  return 'Needs API key';
}

// `embedded`: 'cloud' = API-key providers and remote custom endpoints; 'local' = endpoints on this
// computer. Only the cloud list offers "Add provider".
export default function ProvidersSection({ embedded }: { embedded: 'cloud' | 'local' }) {
  const supported = window.claude?.native?.supported === true;

  const [rows, setRows] = useState<ProviderStatus[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  // The new row's check result and, for a local address, a note that it moved to Local
  // models, since this list will not show it.
  const [justAdded, setJustAdded] = useState<{ id: string; label: string; result: { tone: 'ok' | 'bad'; text: string } | null; local: boolean } | null>(null);
  // A literal name: tests/shoot-screens.test.ts reads registrations from the source.
  // Only the cloud list registers.
  useScreenOpen('settings/assistant/cloud/add-provider', () => setAdding(true), undefined, embedded !== 'local');

  const refresh = useCallback(async () => {
    try {
      const list = await safeProviders.list();
      setRows(list);
      setListError(null);
    } catch (e) {
      setListError(plainMessage(e, 'Could not load your providers.'));
      setRows((prev) => prev ?? []); // stop the skeleton
    }
  }, []);

  useEffect(() => {
    if (!supported) return;
    void refresh();
  }, [supported, refresh]);

  if (!supported) return null;

  // Providers with their own cards are hidden.
  const visibleRows = rows === null
    ? null
    : rows.filter((p) => {
        if (p.type === 'local-engine' || p.type === 'openrouter' || p.type === 'chatgpt') return false;
        const local = p.type === 'openai-compatible' && isLocalEndpoint(p.baseUrl);
        return embedded === 'local' ? local : !local;
      });
  const canAdd = embedded !== 'local';

  return (
    <section>
      {visibleRows === null ? (
        <p className="text-2xs text-fg-muted px-1">Loading…</p>
      ) : (
        <div className="space-y-2">
          {/* A hard load failure still leaves Add provider usable and Retry re-runs list(). */}
          {listError && (
            <ErrorState
              variant="inline"
              message={visibleRows.length === 0
                ? `Couldn't load providers — ${listError}`
                : `Couldn't refresh — ${listError}`}
              onRetry={() => void refresh()}
            />
          )}

          {visibleRows.map((p) => (
            <ProviderRow key={p.id} provider={p} onChanged={refresh}
              // Only a failed check carries over: a passing one would repeat the "Connected" status.
              initialNote={justAdded?.id === p.id && justAdded.result?.tone === 'bad' ? justAdded.result : null} />
          ))}

          {/* A local-address provider moves to Local models: say so. */}
          {justAdded?.local && !adding && (
            <Callout tone="info" compact>{justAdded.label} is saved under Local models, because it runs on this computer.</Callout>
          )}

          {!canAdd ? null : adding ? (
            <ProviderForm
              onCancel={() => setAdding(false)}
              onDone={async (result, saved) => {
                setAdding(false);
                setJustAdded(saved ? { id: saved.id, label: saved.label, result, local: !!saved.baseUrl && isLocalEndpoint(saved.baseUrl) } : null);
                await refresh();
              }}
            />
          ) : (
            <Button variant="secondary" onClick={() => setAdding(true)} className="w-full py-2.5">
              Add provider
            </Button>
          )}
        </div>
      )}
    </section>
  );
}

/** Model-list part of the status line; nothing when unknown, never a guessed count. */
function modelsWord(p: ProviderStatus): string | null {
  if (!p.models || p.models.count <= 0) return null;
  const n = `${p.models.count} model${p.models.count === 1 ? '' : 's'}`;
  return p.models.source === 'endpoint' ? `${n}, listed by this service` : n;
}

/** Host of an address ("api.inceptionlabs.ai"), shown in brackets after a name. */
function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

/** The one card shape for providers and the form, matching the OpenRouter / ChatGPT cards. */
function ProviderCard({ title, status, actions, children, screen }: {
  title: React.ReactNode;
  status?: React.ReactNode;
  actions?: React.ReactNode;
  children?: React.ReactNode;
  screen?: string;
}) {
  return (
    <div className={`${CARD_LEVEL_1} px-3 py-2.5`}>
      {screen && <ScreenMark name={screen} />}
      <div className="flex items-start gap-3">
        <div className="flex-1 min-w-0">
          <p className="text-xs text-fg font-medium truncate">{title}</p>
          {status && <p className="text-2xs mt-0.5 text-fg-muted">{status}</p>}
        </div>
        {actions && <div className="shrink-0 flex items-center gap-1.5">{actions}</div>}
      </div>
      {/* toArray: all-false conditional children would otherwise draw an empty box. */}
      {React.Children.toArray(children).length > 0 && <div className="mt-2.5 space-y-2">{children}</div>}
    </div>
  );
}

function ProviderRow({ provider, onChanged, initialNote }: {
  provider: ProviderStatus;
  onChanged: () => Promise<void>;
  /** The check run when this provider was just added. */
  initialNote?: { tone: 'ok' | 'bad'; text: string } | null;
}) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ tone: 'ok' | 'bad'; text: string } | null>(initialNote ?? null);
  const [confirmingRemove, setConfirmingRemove] = useState(false);

  useEffect(() => { if (initialNote) setNote(initialNote); }, [initialNote]);

  const isLocal = provider.type === 'local-engine';

  const runTest = async () => {
    setBusy(true);
    setNote(null);
    const res = await safeProviders.test(provider.id);
    setNote({ tone: res.ok ? 'ok' : 'bad', text: res.message });
    setBusy(false);
  };

  const toggleEnabled = async () => {
    setBusy(true);
    setNote(null);
    try {
      // Config fields ONLY: derived status fields would get persisted.
      const { builtIn, hasKey, ready, health, models, ...config } = provider;
      await safeProviders.upsert({ ...config, enabled: !provider.enabled });
      await onChanged();
    } catch (e) {
      setNote({ tone: 'bad', text: plainMessage(e, 'Could not update the provider.') });
    } finally {
      setBusy(false);
    }
  };

  const confirmRemove = async () => {
    setBusy(true);
    setNote(null);
    try {
      await safeProviders.remove(provider.id);
      setConfirmingRemove(false);
      await onChanged();
    } catch (e) {
      setNote({ tone: 'bad', text: plainMessage(e, 'Could not remove the provider.') });
    } finally {
      // In finally, so a row that stays mounted is not stuck disabled.
      setBusy(false);
    }
  };

  if (editing) {
    return (
      <ProviderForm
        initial={provider}
        onCancel={() => setEditing(false)}
        onDone={async (result) => { setEditing(false); setNote(result?.tone === 'bad' ? result : null); await onChanged(); }}
      />
    );
  }

  // Also read the SAVED check, so a refused key still reads refused after Settings reopens.
  const savedRefusal = !note && provider.health?.verdict === 'rejected'
    ? { tone: 'bad' as const, text: 'The API key was rejected — check it and try again.' } : null;
  const shown = note ?? savedRefusal;
  // One notice box holds the problem and its fixes (design guide).
  const failed = shown?.tone === 'bad';
  // A failed check outranks the saved state: "Connected" above "rejected" contradicts.
  const models = provider.ready && !failed ? modelsWord(provider) : null;
  const status = failed && provider.enabled ? 'Not connected' : stateWord(provider);
  const title = provider.baseUrl && provider.type === 'openai-compatible'
    ? <>{provider.label} <span className="text-fg-muted font-normal">({hostOf(provider.baseUrl)})</span></>
    : provider.label;

  return (
    <ProviderCard
      title={title}
      status={<>{status}{models ? ` · ${models}` : ''}</>}
      actions={isLocal ? null : (
        // Edit opens the same form, key included. The switch sits last, like a setting's.
        <>
          {!confirmingRemove && !failed && (
            <>
              <Button variant="secondary" size="sm" onClick={() => { setEditing(true); setNote(null); }}>
                {provider.hasKey || provider.type === 'openai-compatible' ? 'Edit' : 'Add key'}
              </Button>
              <Button variant="secondary" size="sm" onClick={() => void runTest()} disabled={busy}>
                {busy ? 'Testing…' : 'Test'}
              </Button>
              {/* danger-outline: removing deletes a key the user pasted in. */}
              {!provider.builtIn && (
                <Button variant="danger-outline" size="sm" onClick={() => { setConfirmingRemove(true); setNote(null); }}>
                  Remove
                </Button>
              )}
            </>
          )}
          <Toggle
            checked={provider.enabled}
            onChange={() => void toggleEnabled()}
            disabled={busy}
            aria-label={`Enable ${provider.label}`}
            title={provider.enabled ? 'Enabled' : 'Disabled'}
          />
        </>
      )}
    >
      {failed && shown && (
        <Callout tone="danger" compact actions={<>
          <Button variant="secondary" size="sm" onClick={() => { setEditing(true); setNote(null); }}>Edit</Button>
          <Button size="sm" onClick={() => void runTest()} disabled={busy}>{busy ? 'Testing…' : 'Try again'}</Button>
        </>}>{shown.text}</Callout>
      )}

      {confirmingRemove && (
        <div className={`${CARD_LEVEL_2} space-y-2 rounded-lg p-3`}>
          <p className="text-2xs text-fg-dim leading-relaxed">
            Remove {provider.label}? Its API key is deleted from this {deviceNoun()}.
          </p>
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => setConfirmingRemove(false)} className="flex-1 py-2">
              Cancel
            </Button>
            <Button variant="danger" onClick={() => void confirmRemove()} disabled={busy} className="flex-1 py-2">
              {busy ? 'Removing…' : 'Remove'}
            </Button>
          </div>
        </div>
      )}

      {/* Plain words: no coloured body text. */}
      {note && !failed && <p className="text-2xs text-fg-muted">{note.text}</p>}

      {isLocal && <p className="text-2xs text-fg-muted">Managed in Local models below.</p>}
    </ProviderCard>
  );
}

// The service a form row stands for. Direct-key providers keep their own type;
// every listed service and "Other address…" is an OpenAI-compatible endpoint.
type Choice =
  | { kind: 'direct'; type: DirectProviderType; label: string }
  | { kind: 'service'; service: ServiceEntry }
  | { kind: 'other' };

const OTHER_VALUE = 'other';
const OTHER_LABEL = 'Other address…';

/** Empty when the backend has no list: the form keeps the direct providers and "Other address…". */
function useServices(): ServiceEntry[] {
  const [list, setList] = useState<ServiceEntry[]>([]);
  useEffect(() => {
    let live = true;
    // An older paired computer's bridge may lack it.
    const load = window.claude?.providers?.services;
    if (typeof load !== 'function') return;
    load().then((rows) => { if (live && Array.isArray(rows)) setList(rows); }).catch(() => { /* the direct choices still work */ });
    return () => { live = false; };
  }, []);
  return list;
}

/** "1M", "260K", "32K" — a context size the way people say it. */
function contextWord(tokens: number): string {
  if (tokens >= 1_000_000) return `${+(tokens / 1_000_000).toFixed(1)}M`;
  return `${Math.round(tokens / 1000)}K`;
}
/** "$0.10" — per-million prices with the cents people expect. */
const usd = (n: number) => `$${n < 1 ? n.toFixed(2) : +n.toFixed(2)}`;

/** Closed by default to keep the form short; unpublished facts are not shown. */
function ServiceModels({ service }: { service: ServiceEntry }) {
  const models = service.models ?? [];
  if (models.length === 0) return null;
  return (
    <FoldRow title={`${service.modelCount} supported model${service.modelCount === 1 ? '' : 's'}`}
      description="What this service offers. You pick one in the chat's model menu.">
      <div className="space-y-1.5">
        {models.map((m) => (
          <div key={m.id} className={`${CARD_LEVEL_2} rounded-lg px-2.5 py-2`}>
            <p className="text-xs text-fg">{m.label}</p>
            <div className="mt-1 flex gap-1 overflow-x-auto scroll-mask-x">
              {m.contextLength ? <Chip>{contextWord(m.contextLength)} context</Chip> : null}
              {m.priceIn != null && m.priceOut != null ? <Chip>{usd(m.priceIn)} in · {usd(m.priceOut)} out per 1M</Chip> : null}
              {m.tools === false ? <Chip>No tools</Chip> : null}
            </div>
          </div>
        ))}
      </div>
    </FoldRow>
  );
}

/** One form for Add and Edit, so wording and validation cannot drift. */
function ProviderForm({ initial, onDone, onCancel }: {
  initial?: ProviderStatus;
  /** After a save; `result` is the connection check, shown on the row. */
  onDone: (result: { tone: 'ok' | 'bad'; text: string } | null, saved?: { id: string; label: string; baseUrl?: string }) => Promise<void>;
  onCancel: () => void;
}) {
  const services = useServices();
  const editing = initial !== undefined;

  // Big three direct providers, listed services A–Z, then a typed address.
  const options = useMemo<SelectOption[]>(() => [
    ...DIRECT_PROVIDERS.map((d) => ({ value: `direct:${d.type}`, label: `${d.label} (${d.host})` })),
    ...services.map((s) => ({ value: `service:${s.id}`, label: `${s.label} (${hostOf(s.baseUrl)})` })),
    { value: OTHER_VALUE, label: OTHER_LABEL },
  ], [services]);

  const choiceFor = useCallback((value: string): Choice | null => {
    if (value === OTHER_VALUE) return { kind: 'other' };
    if (value.startsWith('direct:')) {
      const d = DIRECT_PROVIDERS.find((x) => `direct:${x.type}` === value);
      return d ? { kind: 'direct', type: d.type, label: d.label } : null;
    }
    const s = services.find((x) => `service:${x.id}` === value);
    return s ? { kind: 'service', service: s } : null;
  }, [services]);

  const initialValue = (): string => {
    if (!initial) return '';
    if (isDirectProvider(initial.type)) return `direct:${initial.type}`;
    return OTHER_VALUE;
  };
  const [value, setValue] = useState(initialValue);
  useEffect(() => {
    // The list arrives late: then show an edited provider's address as its listed service.
    if (!initial?.baseUrl || value !== OTHER_VALUE) return;
    const s = services.find((x) => sameEndpoint(x.baseUrl, initial.baseUrl!));
    if (s) setValue(`service:${s.id}`);
  }, [services]); // eslint-disable-line react-hooks/exhaustive-deps

  const choice = value ? choiceFor(value) : null;
  const [label, setLabel] = useState(initial?.label ?? '');
  const [labelTouched, setLabelTouched] = useState(editing);
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? '');
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A typed address needs no key (Ollama, a company proxy often have none); an empty
  // box keeps a saved key.
  const keyRequired = choice !== null && choice.kind !== 'other' && !(editing && initial?.hasKey);

  // Picking grows the form below the fold, so scroll to the button. Only after a pick:
  // opening a saved provider moves nothing.
  const lastRowRef = useRef<HTMLDivElement>(null);
  const [picks, setPicks] = useState(0);
  useEffect(() => {
    // jsdom has no scrollIntoView.
    if (picks > 0) lastRowRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [picks]);

  const pick = (next: string) => {
    const c = choiceFor(next);
    if (!c) return false;
    setValue(next);
    setPicks((n) => n + 1);
    setError(null);
    // The name fills from the pick until the user types one.
    if (!labelTouched) setLabel(c.kind === 'direct' ? `${c.label} API Key` : c.kind === 'service' ? `${c.service.label} API Key` : '');
    return true;
  };

  const submit = async () => {
    if (!choice) { setError('Choose a provider.'); return; }
    const address = choice.kind === 'service' ? choice.service.baseUrl : choice.kind === 'other' ? baseUrl.trim() : undefined;
    if (choice.kind === 'other' && !address) { setError('Type the service’s address.'); return; }
    const name = label.trim() || (choice.kind === 'other' && address ? hostOf(address) : '');
    if (!name) { setError('Give the provider a name.'); return; }
    const key = apiKey.trim();
    if (keyRequired && !key) { setError('Paste your API key.'); return; }
    setBusy(true);
    setError(null);
    try {
      // Config fields only; adding lets the registry mint the id.
      const id = await safeProviders.upsert({
        ...(initial ? { id: initial.id } : {}),
        type: choice.kind === 'direct' ? choice.type : 'openai-compatible',
        label: name,
        ...(address ? { baseUrl: address } : {}),
        enabled: initial?.enabled ?? true,
      });
      if (key) await safeProviders.setKey(id, key);
      // Check after saving and show it on the row; a failure never unsaves what was typed.
      const res = await safeProviders.test(id);
      await onDone({ tone: res.ok ? 'ok' : 'bad', text: res.message }, { id, label: name, baseUrl: address });
    } catch (e) {
      setError(plainMessage(e, editing ? 'Could not save the provider.' : 'Could not add the provider.'));
      setBusy(false);
    }
  };

  return (
    <ProviderCard
      screen={editing ? undefined : 'settings/assistant/cloud/add-provider'}
      title={editing ? `Edit ${initial!.label}` : 'Add provider'}
      // Closing is the card's ✕, like a popup; Cancel / Add appear once there is something to add.
      actions={<CloseButton size="icon-sm" label={editing ? 'Stop editing' : 'Close Add provider'} onClick={onCancel} />}
    >
      {/* A search, not a type list: picking a service fills in its address. */}
      {/* Label grouped like Name and API key: a negative margin crowded the title. */}
      <div className="space-y-1">
        <p className="text-2xs text-fg-muted">Provider</p>
        <TypeableSelect
          options={options}
          value={value}
          onCommit={pick}
          filter={(o, q) => o.value === OTHER_VALUE || o.label.toLowerCase().includes(q)}
          placeholder="Search, for example DeepSeek or Inception"
          aria-label="Provider"
          disabled={busy}
        />
      </div>

      {choice?.kind === 'service' && <ServiceModels service={choice.service} />}

      {choice?.kind === 'other' && (
        <div className="space-y-1">
          <label htmlFor="add-provider-baseurl" className="text-2xs text-fg-muted">Address</label>
          <TextInput
            id="add-provider-baseurl"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="https://api.example.com/v1"
            className="w-full"
          />
        </div>
      )}

      {choice && (
        <>
          <div className="space-y-1">
            <label htmlFor="add-provider-label" className="text-2xs text-fg-muted">Name</label>
            <TextInput
              id="add-provider-label"
              value={label}
              onChange={(e) => { setLabel(e.target.value); setLabelTouched(true); }}
              placeholder={choice.kind === 'other' ? 'e.g. Work server' : undefined}
              className="w-full"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="add-provider-key" className="text-2xs text-fg-muted">
              {keyRequired ? 'API key' : 'API key (optional)'}
            </label>
            <TextInput
              id="add-provider-key"
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit(); }}
              placeholder={editing && initial?.hasKey ? 'Leave empty to keep the saved key' : 'Paste API key'}
              className="w-full"
            />
          </div>

          {error && <FieldError as="p">{error}</FieldError>}

          {/* One filled button, outlined way back beside it, both right. */}
          <div ref={lastRowRef} className="flex justify-end gap-2 pt-1 scroll-mb-6">
            <Button variant="secondary" size="sm" onClick={onCancel}>Cancel</Button>
            <Button size="sm" onClick={() => void submit()} disabled={busy}>
              {busy ? 'Checking…' : editing ? 'Save' : 'Add provider'}
            </Button>
          </div>
        </>
      )}
    </ProviderCard>
  );
}
