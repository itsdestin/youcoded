import React from 'react';
import { useArtifactSelectorOptional } from '../state/ArtifactContext';
import { looksLikeExtension } from '../hooks/useInlineFilepathDetector';
import { FilepathToken } from './FilepathToken';

// The path finder needs a folder separator so prose words don't become buttons.
// But a bare inline-code name becomes a file chip when exactly one file of that
// name is on this session's file list.
const BARE_NAME_RE = /^[\w][\w.-]*\.([A-Za-z0-9]+)$/;

/** The inline `code` renderer for a chat message that has a session: a bare file name this session worked on is a file chip. */
export function BareFileCode({ sessionId, Base, ...rest }: { sessionId: string; Base: React.ElementType } & Record<string, any>) {
  const text = typeof rest.children === 'string' ? rest.children : null;
  const m = rest['data-block'] === undefined && text ? BARE_NAME_RE.exec(text) : null;
  const name = m && looksLikeExtension(m[1]) ? text : null;
  // Selector returns an existing record or undefined (never a new object), so it only re-renders when the answer moves.
  const record = useArtifactSelectorOptional((s) => {
    if (!name) return undefined;
    const hits = (s.sessionArtifacts[sessionId] ?? []).filter((a) => {
      const p = ((a.kind === 'internal' ? a.path : a.absolutePath) ?? '').replace(/\\/g, '/');
      return p.split('/').pop() === name;
    });
    // Two different files with one name: refuse to guess which is meant.
    return hits.length === 1 ? hits[0] : undefined;
  });
  const cwd = useArtifactSelectorOptional((s) => s.sessionCwd?.[sessionId]);
  if (!record || !name) return <Base {...rest} />;
  const full = record.kind === 'internal'
    ? (cwd ? cwd.replace(/[\\/]+$/, '') + '/' + record.path : record.path)
    : record.absolutePath;
  if (!full) return <Base {...rest} />;
  return <FilepathToken path={full} sessionId={sessionId} />;
}
