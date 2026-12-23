// On the permission card for a write to ~/.youcoded/mcp.json: what a Yes does to the person's connections.
// "Creating a file · mcp.json" over one line of JSON did not say that it could remove all of them.
import { useEffect, useState } from 'react';
import { Callout } from '../ui';
import { asString } from '../../utils/tool-input';
import type { ToolCallState } from '../../../shared/types';

export function isConnectionsFileWrite(tool: Pick<ToolCallState, 'toolName' | 'input'>): boolean {
  return (tool.toolName === 'Write' || tool.toolName === 'Edit')
    && /(^|[\\/])\.youcoded[\\/]mcp\.json$/.test(asString(tool.input.file_path));
}

/** The names in the new file, or null when it is not in the form the app reads. */
function namesIn(content: string): { id: string; label: string }[] | null {
  try {
    const servers = (JSON.parse(content) as { servers?: unknown })?.servers;
    if (!Array.isArray(servers)) return null;
    return servers.flatMap((s) => (s && typeof s.id === 'string'
      ? [{ id: s.id, label: typeof s.label === 'string' && s.label ? s.label : s.id }] : []));
  } catch {
    return null; // benign: unreadable JSON is exactly "not in the form the app reads"
  }
}

export function connectionChange(current: { id: string; label: string }[], content: string): string {
  const next = namesIn(content);
  const list = (rows: { label: string }[]) => rows.map((r) => r.label).join(', ');
  if (!next) {
    return `The new file is not in the form YouCoded reads${current.length ? `, so you would lose ${list(current)}` : ', so nothing in it would be added'}.`;
  }
  const added = next.filter((n) => !current.some((c) => c.id === n.id));
  const removed = current.filter((c) => !next.some((n) => n.id === c.id));
  if (!added.length && !removed.length) return 'Keeps the same connections; their settings may change.';
  // The current settings are not known here (secrets are masked), so a kept one is never said to be untouched.
  return [added.length ? `Adds ${list(added)}.` : '', removed.length ? `Removes ${list(removed)}.` : '',
    current.length > removed.length ? 'The settings of the others may change.' : ''].filter(Boolean).join(' ');
}

export function McpFileChange({ tool }: { tool: Pick<ToolCallState, 'toolName' | 'input'> }) {
  const [current, setCurrent] = useState<{ id: string; label: string }[] | null>(null);
  useEffect(() => {
    let live = true;
    Promise.resolve(window.claude.mcp?.list())
      .then((r) => { if (live && r) setCurrent(r.connections); })
      .catch(() => { /* benign: the card then says only that this changes connections */ });
    return () => { live = false; };
  }, []);
  // An edit changes part of the file, so what it ends up holding is not known here.
  const detail = tool.toolName === 'Write' && current ? ` ${connectionChange(current, asString(tool.input.content))}` : '';
  return (
    <div className="px-3 py-2">
      <Callout tone="warning" compact>This changes your connections.{detail}</Callout>
    </div>
  );
}
