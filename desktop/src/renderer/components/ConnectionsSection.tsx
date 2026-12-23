import { useCallback, useEffect, useRef, useState } from 'react';
import type { McpCheck, McpConnectionView, McpList, McpSaveInput } from '../../shared/mcp-types';
import { Button, Callout, CARD_LEVEL_1, CARD_LEVEL_2, CloseButton, EmptyState, ErrorState, FieldError, FoldRow, LoadingState, Textarea, TextInput, Toggle } from './ui';
import { deviceNoun } from '../platform';
import { plainMessage } from '../utils/ipc-error';
import { useScreenOpen, ScreenMark } from '../shoot-mode';
import { useUnsavedText } from './assistant-settings/unsaved-text';
import { parsePastedConnection, type PastedConnection } from './connections/pasted-connection';

// Settings → Assistant settings → Connections: tool connections (MCP) the assistant can use.
// Cards, add form and remove confirm follow the provider cards (ProvidersSection.tsx).

const api = () => window.claude.mcp;

export const CONNECTIONS_INFO = {
  label: 'What is a connection?',
  body: 'A connection gives the assistant tools from another service or program (sometimes called an MCP server). The service sees whatever the assistant sends it. Claude Code chats get these too, and ask for their own sign-in. A saved key or value is kept encrypted on your computer, so Claude Code outside YouCoded can use it only while YouCoded is open.',
};

/** Said where a key or value is typed, not only behind the info button. */
const KEY_COPY = 'Saved encrypted on your computer.';

export default function ConnectionsSection() {
  // The phone's own backend: there is nothing to manage here.
  if (deviceNoun() === 'phone') {
    return <p className="text-2xs text-fg-muted px-1">Add connections on your computer.</p>;
  }
  return <Connections />;
}

type Checks = Record<string, McpCheck | 'checking' | undefined>;

function Connections() {
  const [data, setData] = useState<McpList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [checks, setChecks] = useState<Checks>({});
  const [form, setForm] = useState<{ editing?: McpConnectionView; program?: boolean } | null>(null);
  const [openTools, setOpenTools] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<string | null>(null);
  const [signInError, setSignInError] = useState<{ id: string; message: string } | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  useScreenOpen('settings/assistant/connections/add', () => setForm({}));
  useScreenOpen('settings/assistant/connections/add-program', () => setForm({ program: true }));

  const latest = useRef<Record<string, number>>({});
  const check = useCallback(async (id: string) => {
    // A slow check from before an edit must not overwrite the newer answer.
    const turn = (latest.current[id] ?? 0) + 1;
    latest.current[id] = turn;
    setChecks((c) => ({ ...c, [id]: 'checking' }));
    let result: McpCheck;
    try {
      result = await api().check(id);
    } catch (e) {
      result = { state: 'failed', tools: [], message: plainMessage(e, "Couldn't check this connection.") };
    }
    if (alive.current && latest.current[id] === turn) setChecks((c) => ({ ...c, [id]: result }));
  }, []);

  const refresh = useCallback(async (): Promise<McpList | null> => {
    try {
      const list = await api().list();
      if (!alive.current) return null;
      setData(list);
      setLoadError(null);
      return list;
    } catch (e) {
      if (alive.current) setLoadError(plainMessage(e, "Couldn't load your connections."));
      return null;
    }
  }, []);

  // Each connection that is on is checked when the page opens, so "Connected" is true now.
  const load = useCallback(async () => {
    const list = await refresh();
    for (const c of list?.connections ?? []) if (c.enabled) void check(c.id);
    // A sign-in started before the page was closed is still waiting.
    const round = await api().signInStatus().catch(() => null); // benign: the button still starts one
    if (alive.current && round?.state === 'waiting' && round.id) setWaiting(round.id);
  }, [refresh, check]);
  useEffect(() => { void load(); }, [load]);

  // The browser round trip ends on the computer; ask until it does.
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => {
      if (document.hidden) return;
      api().signInStatus().then(async (s) => {
        if (s.state === 'waiting' || !alive.current) return;
        setWaiting(null);
        if (s.state === 'failed') setSignInError({ id: waiting, message: s.message ?? "The sign-in didn't finish." });
        await refresh();
        void check(waiting);
      }).catch(() => { /* benign: a missed poll is asked again in a second */ });
    }, 1000);
    return () => clearInterval(timer);
  }, [waiting, refresh, check]);

  const signIn = async (id: string) => {
    setSignInError(null);
    setWaiting(id);
    try {
      if (await api().signIn(id) === false) throw new Error('Sign in from your computer.');
    } catch (e) {
      if (!alive.current) return;
      setWaiting(null);
      setSignInError({ id, message: plainMessage(e, "Couldn't start the sign-in.") });
    }
  };
  const cancelSignIn = async () => {
    setWaiting(null);
    await api().cancelSignIn().catch(() => { /* benign: the round also times out by itself */ });
  };

  if (!data) {
    return loadError
      ? <ErrorState variant="inline" message={loadError} onRetry={() => void load()} />
      : <LoadingState what="connections" variant="inline" />;
  }

  const saved = async (id: string) => {
    setForm(null);
    const list = await refresh();
    if (!list) return;
    // Straight to the answer: what did this give the assistant?
    setOpenTools(id);
    void check(id);
  };

  const formCard = form && (
    <ConnectionForm
      key={form.editing?.id ?? (form.program ? 'new-program' : 'new')}
      initial={form.editing}
      startProgram={form.program}
      programsAllowed={data.onThisComputer}
      onCancel={() => setForm(null)}
      onSaved={saved}
    />
  );

  return (
    <section className="space-y-2">
      {data.connections.length > 0 && (
        <p className="text-2xs text-fg-muted px-1">The assistant can use these as tools, in chats you open from now on.</p>
      )}
      {loadError && <ErrorState variant="inline" message={loadError} onRetry={() => void load()} />}
      {data.connections.map((c) => form?.editing?.id === c.id ? <div key={c.id}>{formCard}</div> : (
        <ConnectionCard
          key={c.id}
          connection={c}
          onThisComputer={data.onThisComputer}
          check={checks[c.id]}
          toolsOpen={openTools === c.id}
          waiting={waiting === c.id}
          signInError={signInError?.id === c.id ? signInError.message : null}
          onTest={() => { setOpenTools(c.id); void check(c.id); }}
          onHideTools={() => setOpenTools(null)}
          onRetry={() => void check(c.id)}
          onSignIn={() => void signIn(c.id)}
          onCancelSignIn={() => void cancelSignIn()}
          onEdit={() => { setForm({ editing: c }); setSignInError(null); }}
          onChanged={async (recheck) => { await refresh(); if (recheck) void check(c.id); }}
        />
      ))}
      {form && !form.editing ? formCard : data.connections.length === 0 ? (
        <EmptyState message="No connections yet." action={{ label: 'Add connection', onClick: () => setForm({}) }} />
      ) : (
        <Button variant="secondary" onClick={() => setForm({})} className="w-full">Add connection</Button>
      )}
      {data.unreadable > 0 && (
        // A notice, not small print: it can be the only sign of why the list is empty.
        <Callout tone="warning" compact>
          {data.unreadable === 1 ? '1 entry' : `${data.unreadable} entries`} written by hand in the settings file couldn't be read. Nothing here changes {data.unreadable === 1 ? 'it' : 'them'}. Add {data.unreadable === 1 ? 'it' : 'them'} with Add connection.
        </Callout>
      )}
    </section>
  );
}

function hostOf(address: string): string {
  try { return new URL(address).host; } catch { return address; }
}

function statusLine(c: McpConnectionView, check: McpCheck | 'checking' | undefined, waiting: boolean): string {
  const where = c.kind === 'web' ? hostOf(c.address ?? '') : 'Program on your computer';
  const word = waiting ? 'Waiting for you to finish in your browser…'
    : !c.enabled ? 'Off'
    : check === 'checking' ? 'Checking…'
    : check?.state === 'connected' ? `Connected · ${check.tools.length === 1 ? '1 tool' : `${check.tools.length} tools`}`
    : check?.state === 'needs-sign-in' ? 'Needs sign-in'
    : check?.state === 'failed' ? "Couldn't connect"
    : null;
  return word ? `${word} · ${where}` : where;
}

function ConnectionCard({ connection: c, onThisComputer, check, toolsOpen, waiting, signInError, onTest, onHideTools, onRetry, onSignIn, onCancelSignIn, onEdit, onChanged }: {
  connection: McpConnectionView;
  onThisComputer: boolean;
  check: McpCheck | 'checking' | undefined;
  toolsOpen: boolean;
  waiting: boolean;
  signInError: string | null;
  onTest: () => void;
  onHideTools: () => void;
  onRetry: () => void;
  onSignIn: () => void;
  onCancelSignIn: () => void;
  onEdit: () => void;
  onChanged: (recheck: boolean) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Switched off, problems stay quiet unless the person pressed Test.
  const showProblems = c.enabled || toolsOpen;
  // A phone may look at a program connection but not change what runs on the computer.
  const locked = c.kind === 'program' && !onThisComputer;
  const result = check === 'checking' ? undefined : check;

  const run = async (action: () => Promise<unknown>, recheck: boolean, fallback: string) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      await onChanged(recheck);
    } catch (e) {
      setError(plainMessage(e, fallback));
    } finally {
      setBusy(false);
    }
  };

  return (
    // The custom-provider card's shape: its switch stays on the title line at phone width.
    <div className={`${CARD_LEVEL_1} px-3 py-2.5`}>
      <div className="flex items-start gap-3">
        <div className="flex-1 min-w-0">
          <p className="text-xs text-fg font-medium truncate">{c.label}</p>
          <p className="text-2xs mt-0.5 text-fg-muted">{statusLine(c, check, waiting)}</p>
        </div>
        <Toggle
          checked={c.enabled}
          disabled={busy || locked}
          aria-label={`Turn on ${c.label}`}
          title={locked ? 'Change this on your computer' : c.enabled ? 'On' : 'Off'}
          onChange={(next) => void run(() => api().setEnabled(c.id, next), next, "Couldn't change this connection.")}
        />
      </div>
      <div className="mt-2.5 space-y-2">
        {waiting && <Button variant="secondary" size="sm" onClick={onCancelSignIn}>Cancel sign-in</Button>}
        {signInError && !waiting && <ErrorState variant="inline" message={signInError} onRetry={onSignIn} />}
        {showProblems && !waiting && result?.state === 'needs-sign-in' && !signInError && (
          onThisComputer
            ? <Callout tone="warning" compact actions={<Button size="sm" onClick={onSignIn}>Sign in</Button>}>{result.message ?? 'Sign in to use this connection.'}</Callout>
            : <Callout tone="warning" compact>Sign in from your computer.</Callout>
        )}
        {showProblems && result?.state === 'failed' && (
          <ErrorState variant="inline" message={result.message ?? "Couldn't connect."} details={result.details} onRetry={onRetry} />
        )}
        {error && <FieldError as="p">{error}</FieldError>}

        {toolsOpen && result?.state === 'connected' && (
          result.tools.length === 0 ? <p className="text-2xs text-fg-muted">Connected, but it offers no tools.</p> : (
            // Fill on the wrapper, fade on the scroller, so the fade does not wash out the frame.
            <div className={`${CARD_LEVEL_2} rounded-lg px-2.5 py-2`}>
              <ul className="space-y-1.5 max-h-40 overflow-y-auto scroll-mask" aria-label={`Tools from ${c.label}`}>
                {result.tools.map((t) => (
                  <li key={t.name} className="text-2xs">
                    <span className="text-fg break-all">{t.name}</span>
                    {t.description && <span className="block text-fg-muted line-clamp-2">{t.description}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )
        )}

        {confirming ? (
          <div className={`${CARD_LEVEL_2} space-y-2 rounded-lg p-3`}>
            <p className="text-2xs text-fg-dim leading-relaxed">
              Remove {c.label}? Any saved key or sign-in for it is deleted from this computer.
            </p>
            <div className="flex gap-2">
              <Button variant="secondary" onClick={() => setConfirming(false)} className="flex-1">Cancel</Button>
              <Button variant="danger" disabled={busy} className="flex-1"
                onClick={() => void run(() => api().remove(c.id), false, "Couldn't remove this connection.")}>
                {busy ? 'Removing…' : 'Remove'}
              </Button>
            </div>
          </div>
        ) : locked ? (
          <p className="text-2xs text-fg-muted">Change this on your computer.</p>
        ) : (
          <div className="flex flex-wrap items-center gap-1.5">
            {toolsOpen && result?.state === 'connected'
              ? <Button variant="secondary" size="sm" onClick={onHideTools}>Hide tools</Button>
              : <Button variant="secondary" size="sm" onClick={onTest} disabled={check === 'checking'}>{check === 'checking' ? 'Testing…' : 'Test'}</Button>}
            {c.signedIn && onThisComputer && (
              <Button variant="secondary" size="sm" disabled={busy}
                onClick={() => void run(() => api().signOut(c.id), c.enabled, "Couldn't sign out.")}>Sign out</Button>
            )}
            <Button variant="secondary" size="sm" onClick={onEdit}>Edit</Button>
            <Button variant="danger-outline" size="sm" onClick={() => { setConfirming(true); setError(null); }}>Remove</Button>
          </div>
        )}
      </div>
    </div>
  );
}

const Field = ({ id, label, children }: { id: string; label: string; children: React.ReactNode }) => (
  <div className="space-y-1">
    <label htmlFor={id} className="block text-2xs text-fg-muted">{label}</label>
    {children}
  </div>
);

function ConnectionForm({ initial, startProgram, programsAllowed, onCancel, onSaved }: {
  initial?: McpConnectionView;
  startProgram?: boolean;
  programsAllowed: boolean;
  onCancel: () => void;
  onSaved: (id: string) => Promise<void>;
}) {
  const [asProgram, setAsProgram] = useState(initial ? initial.kind === 'program' : !!startProgram && programsAllowed);
  const [label, setLabel] = useState(initial?.label ?? '');
  const [address, setAddress] = useState(initial?.address ?? '');
  const [key, setKey] = useState('');
  const [removeKey, setRemoveKey] = useState(false);
  const [program, setProgram] = useState(initial?.program ?? '');
  const [args, setArgs] = useState((initial?.args ?? []).join('\n'));
  const [env, setEnv] = useState((initial?.env ?? []).map((e) => ({ name: e.name, value: '', saved: e.set })));
  const typed = JSON.stringify([label, address, key, removeKey, program, args, env]);
  const [typedAtStart] = useState(typed);
  useUnsavedText(typed !== typedAtStart);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filled, setFilled] = useState<string | null>(null);

  // A website's snippet fills the fields; only for a new connection, whose kind is still open.
  const fill = (found: PastedConnection) => {
    if (found.program && !programsAllowed) { setError('Connections that run a program are added on your computer.'); return; }
    if (found.label) setLabel(found.label);
    setAsProgram(!!found.program);
    if (found.program) {
      setProgram(found.program);
      setArgs((found.args ?? []).join('\n'));
      setEnv((found.env ?? []).map((e) => ({ ...e, saved: false })));
    } else {
      setAddress(found.address ?? '');
      setKey(found.key ?? '');
    }
    setError(null);
    setFilled(`Filled in for you. Check it, then press Add.${found.leftOut ? ` Left out, because there is no box for it: ${found.leftOut.join(', ')}.` : ''}${found.more ? ` It listed ${found.more + 1}; this is the first, so add the others one at a time.` : ''}`);
  };
  const onPaste = (e: React.ClipboardEvent) => {
    const text = e.clipboardData.getData('text/plain');
    // A name can start with a program's word ("Docker Hub"): from that box only a website's snippet fills.
    if (e.currentTarget.id === 'connection-name' && !/^\s*([{"`]|(\$\s+)?claude\s+mcp\s+add\s)/.test(text)) return;
    const found = initial ? null : parsePastedConnection(text);
    if (!found) return;
    e.preventDefault();
    fill(found);
  };

  const setRow = (i: number, patch: { name?: string; value?: string }) =>
    setEnv((rows) => rows.map((r, n) => (n === i ? { ...r, ...patch } : r)));

  const submit = async () => {
    // Typed or dropped rather than pasted: show what it becomes before anything is added.
    const found = !initial && !asProgram ? parsePastedConnection(address) : null;
    if (found) { setAddress(''); fill(found); return; }
    if (asProgram ? !program.trim() : !address.trim()) {
      setError(asProgram ? 'Enter the program to run.' : 'Enter the web address.');
      return;
    }
    const input: McpSaveInput = asProgram
      ? { id: initial?.id, label, kind: 'program', program, args: args.split('\n').map((a) => a.trim()).filter(Boolean), env: env.filter((e) => e.name.trim()).map(({ name, value }) => ({ name, value })) }
      : { id: initial?.id, label, kind: 'web', address, key, removeKey };
    setBusy(true);
    setError(null);
    try {
      const { id } = await api().save(input);
      await onSaved(id);
    } catch (e) {
      setError(plainMessage(e, "Couldn't save the connection."));
      setBusy(false);
    }
  };
  const onEnter = (e: React.KeyboardEvent) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit(); };
  const keySaved = initial?.key === 'set' && !removeKey;

  const programFields = (
    <div className="space-y-2">
      <Callout tone="warning" compact>
        This runs a program on your computer with the same access you have. Add only one you trust. The service behind it sees what the assistant sends it.
      </Callout>
      <Field id="connection-program" label="Program">
        <TextInput id="connection-program" onPaste={onPaste} value={program} onChange={(e) => setProgram(e.target.value)} onKeyDown={onEnter} placeholder="npx" className="w-full" />
      </Field>
      <Field id="connection-args" label="Arguments, one per line">
        <Textarea id="connection-args" value={args} onChange={(e) => setArgs(e.target.value)} rows={3} placeholder={'-y\n@example/weather-server'} className="w-full" />
      </Field>
      <div className="space-y-1">
        <p className="text-2xs text-fg-muted">Environment values (optional)</p>
        {env.map((row, i) => (
          <div key={i} className="flex items-center gap-1.5">
            <TextInput aria-label={`Name ${i + 1}`} value={row.name} onChange={(e) => setRow(i, { name: e.target.value })} placeholder="NAME" className="flex-1 min-w-0" />
            <TextInput aria-label={`Value ${i + 1}`} type="password" value={row.value} onChange={(e) => setRow(i, { value: e.target.value })}
              placeholder={row.saved ? 'Saved' : 'Value'} className="flex-1 min-w-0" />
            <CloseButton size="icon-sm" label={`Remove value ${i + 1}`} onClick={() => setEnv((rows) => rows.filter((_, n) => n !== i))} />
          </div>
        ))}
        <Button variant="secondary" size="sm" onClick={() => setEnv((rows) => [...rows, { name: '', value: '', saved: false }])}>Add value</Button>
        {env.length > 0 && <p className="text-2xs text-fg-muted">{KEY_COPY}</p>}
      </div>
    </div>
  );

  return (
    <div className={`${CARD_LEVEL_1} px-3 py-2.5 space-y-2`}>
      <ScreenMark name={asProgram ? 'settings/assistant/connections/add-program' : 'settings/assistant/connections/add'} />
      <div className="flex items-start justify-between gap-3">
        <p className="text-xs text-fg font-medium">{initial ? `Edit ${initial.label}` : 'Add connection'}</p>
        <CloseButton size="icon-sm" label={initial ? 'Stop editing' : 'Close Add connection'} onClick={onCancel} />
      </div>
      <Field id="connection-name" label="Name (optional)">
        <TextInput id="connection-name" onPaste={onPaste} value={label} onChange={(e) => setLabel(e.target.value)} onKeyDown={onEnter} placeholder="e.g. Weather" className="w-full" />
      </Field>

      {!asProgram && (
        <>
          <Field id="connection-address" label="Web address">
            <TextInput id="connection-address" onPaste={onPaste} value={address} onChange={(e) => setAddress(e.target.value)} onKeyDown={onEnter} placeholder={initial ? 'https://example.com/mcp' : 'Paste address or setup'} className="w-full" />
          </Field>
          <Field id="connection-key" label="Key (optional)">
            <TextInput id="connection-key" type="password" value={key} onChange={(e) => setKey(e.target.value)} onKeyDown={onEnter}
              placeholder={keySaved ? 'Leave empty to keep the saved key' : 'If you were given one'} className="w-full" />
          </Field>
          {initial?.key === 'set' && (
            removeKey
              ? <p className="text-2xs text-fg-muted">The saved key will be removed when you save.</p>
              : <Button variant="secondary" size="sm" onClick={() => setRemoveKey(true)}>Remove saved key</Button>
          )}
          <p className="text-2xs text-fg-muted">
            {initial ? 'A different website clears the saved key and sign-in. ' : ''}The service sees what the assistant sends it.
            {(key || keySaved) && ` ${KEY_COPY}`}
          </p>
        </>
      )}

      {/* A saved connection keeps its kind; only a new one chooses. */}
      {initial ? (asProgram && programFields) : programsAllowed ? (
        <FoldRow title="Advanced" description="Run a program on this computer instead" open={asProgram} onToggle={(next) => { setAsProgram(next); setError(null); }}>
          {programFields}
        </FoldRow>
      ) : <p className="text-2xs text-fg-muted">Connections that run a program are added on your computer.</p>}

      {filled && <p role="status" className="text-2xs text-fg-muted">{filled}</p>}
      {error && <FieldError as="p">{error}</FieldError>}
      <div className="flex justify-end gap-2 pt-1">
        <Button variant="secondary" size="sm" onClick={onCancel}>Cancel</Button>
        <Button size="sm" onClick={() => void submit()} disabled={busy}>{busy ? 'Saving…' : initial ? 'Save' : 'Add'}</Button>
      </div>
    </div>
  );
}
