import { useCallback, useEffect, useRef, useState } from 'react';
import { KNOWN_LINKED_AGENTS, type LinkedAgentView, type LinkedAgentsWriteResult } from '../../shared/linked-agents';
import { Button, ErrorState, FieldError, FoldRow, LoadingState, SettingRow, TextInput, Toggle } from './ui';
import { getCapabilities } from '../platform';
import { takeOtherAgentsRequest } from './linked-agents-nav';
import { useUnsavedText } from './assistant-settings/unsaved-text';
import { copyText } from './context-menu/clipboard';
import { announceFailed } from '../utils/announce';

// Settings → Specialists → Other agents: the outside agents on this computer, each OFF until switched on, plus a
// command of the person's own. Nothing here installs anything. The computer's own window only: a phone sees the
// hand-off cards in the chat and can answer them.
export default function LinkedAgentsSection() {
  // openInOs is what says "this is the computer's own window".
  const here = getCapabilities().openInOs;
  const [agents, setAgents] = useState<LinkedAgentView[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [writeError, setWriteError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [command, setCommand] = useState('');
  const [busy, setBusy] = useState(false);
  useUnsavedText(adding && !!(name.trim() || command.trim()));

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const rows = await window.claude.linkedAgents.list();
      if (!Array.isArray(rows)) throw new Error('unexpected response');
      setAgents(rows);
    } catch (e) {
      setLoadError(`Couldn’t read the list of other agents. ${(e as Error).message}`);
    }
  }, []);
  useEffect(() => { if (here) void load(); }, [here, load]);
  // Sent here from the model list: open the block, which sits under the specialists, and bring it into view.
  const ref = useRef<HTMLElement>(null);
  const sought = useRef(false);
  const [open, setOpen] = useState(false);
  const loaded = !!agents;
  useEffect(() => {
    if (takeOtherAgentsRequest()) { sought.current = true; setOpen(true); }
    const el = ref.current;
    if (!sought.current || !loaded || !open || !el?.parentElement) return;
    const show = () => el.scrollIntoView?.({ block: 'start' });
    show();
    if (typeof ResizeObserver === 'undefined') return;
    // The specialists above load after this block and push it down, so follow for a moment.
    const observer = new ResizeObserver(show);
    observer.observe(el.parentElement);
    const done = setTimeout(() => { sought.current = false; observer.disconnect(); }, 1500);
    return () => { observer.disconnect(); clearTimeout(done); };
  }, [loaded, open]);

  // Opened once when a program is here: most people have none, and then it stays folded.
  const detected = !!agents?.some((a) => a.found || a.needs);
  useEffect(() => { if (detected) setOpen(true); }, [detected]);

  const write = async (change: () => Promise<LinkedAgentsWriteResult>): Promise<boolean> => {
    setWriteError(null);
    setBusy(true);
    try {
      const result = await change();
      if (!result.ok) { setWriteError(result.error); return false; }
      setAgents(result.agents);
      return true;
    } catch (e) {
      setWriteError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const [copied, setCopied] = useState<string | null>(null);
  const copy = async (command: string) => {
    if (!(await copyText(command))) { announceFailed('copy'); return; }
    setCopied(command);
    setTimeout(() => setCopied(null), 1500);
  };

  const add = async () => {
    if (await write(() => window.claude.linkedAgents.add(name, command))) { setAdding(false); setName(''); setCommand(''); }
  };

  if (!here) return null;
  const missing = KNOWN_LINKED_AGENTS.filter((k) => !agents?.some((a) => a.id === k.id));
  const notInstalled = missing.map((k) => k.name);

  return (
    <section ref={ref} data-testid="linked-agents">
      {/* WHY folded: most people have none of these programs, and the block doubled the Specialists page. */}
      <FoldRow title="Other agents" description="Hand tasks to other agent programs on this computer" open={open} onToggle={setOpen}>
      <p className="mb-2 text-2xs text-fg-dim leading-relaxed">
        In chats with the built-in assistant (not Claude Code), you can ask it to hand a task to another agent on this computer. Each one follows its own safety rules, not YouCoded’s, and may read, change or run things without asking you.
      </p>
      <div className="space-y-2">
        {loadError ? (
          <ErrorState message={loadError} onRetry={() => void load()} variant="inline" />
        ) : agents === null ? (
          <div className="px-1 py-1"><LoadingState what="other agents" variant="inline" /></div>
        ) : (
          <>
            {agents.length === 0 && (
              <p className="px-1 text-2xs text-fg-muted">None found. OpenCode, Hermes, Gemini CLI, Codex and Pi show up here once installed.</p>
            )}
            {agents.map((a) => (
              <SettingRow
                key={a.id}
                variant="item"
                title={a.name}
                truncateTitle
                // WHY the command only for one the person added: "opencode acp" meant nothing on the built-in list.
                description={a.custom
                  ? <>{a.found ? null : 'Not found on this computer: '}<span className="font-mono break-all">{a.command}</span></>
                  : a.needs ? <>Needs one more piece. Run this in a terminal: <span className="block font-mono break-words select-all">{a.needs.install}</span></>
                  : a.found ? 'Installed on this computer' : 'Not found on this computer'}
                accessory={a.custom ? (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void write(() => window.claude.linkedAgents.remove(a.id))}>Remove</Button>
                ) : a.needs ? (
                  <Button size="sm" variant="secondary" onClick={() => void copy(a.needs!.install)}>{copied === a.needs.install ? 'Copied' : 'Copy'}</Button>
                ) : undefined}
                control={(
                  <Toggle
                    checked={a.enabled}
                    disabled={busy || (!a.found && !a.enabled)}
                    aria-label={`Let your assistant hand work to ${a.name}`}
                    onChange={(on) => void write(() => window.claude.linkedAgents.setEnabled(a.id, on))}
                  />
                )}
              />
            ))}
            {agents.length > 0 && notInstalled.length > 0 && (
              <p className="px-1 text-2xs text-fg-muted">
                Also works with {notInstalled.join(', ')} once installed.
              </p>
            )}
            {adding ? (
              <form className="space-y-2 px-1" onSubmit={(e) => { e.preventDefault(); void add(); }}>
                <TextInput aria-label="Name" className="w-full" placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
                <TextInput aria-label="Command" className="w-full" placeholder="Command, e.g. my-agent acp" value={command} onChange={(e) => setCommand(e.target.value)} />
                <p className="text-3xs text-fg-muted">For any agent that supports the Agent Client Protocol (ACP). It is added switched off.</p>
                <div className="flex justify-end gap-1">
                  <Button size="sm" variant="ghost" type="button" onClick={() => { setAdding(false); setWriteError(null); }}>Cancel</Button>
                  <Button size="sm" variant="primary" type="submit" disabled={busy || !name.trim() || !command.trim()}>Add</Button>
                </div>
              </form>
            ) : (
              <div className="flex justify-end">
                <Button size="sm" variant="ghost" onClick={() => setAdding(true)}>Add a command</Button>
              </div>
            )}
          </>
        )}
        {writeError && <div className="px-1"><FieldError>{writeError}</FieldError></div>}
      </div>
      </FoldRow>
    </section>
  );
}
