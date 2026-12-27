// DeliverablesCard — the in-bubble card for files (SendUserFile) and links
// (SendUserLink) the assistant hands over. A link opens in the system browser,
// never the artifact viewer.
//  - ONE card per bubble, last, named "Deliverables" (other files appear in chat
//    without being deliverables), visually distinct from a tool group.
//  - A sideways filmstrip with fades; collapsible, closed by default.
//  - Tiles open through useOpenFilepath, so untracked files still open.
import { bigLine, BigThumb, BigCorner } from './mesh/BigFile';
import { useProjectFile } from './mesh/project-files';
import { announceFailed } from '../utils/announce';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useCompactSurface } from '../state/compact-surface-context';
import type { ToolCallState } from '../../shared/types';
import type { ArtifactRecord } from '../../shared/artifacts/types';
import { useArtifactSelectorOptional } from '../state/ArtifactContext';
import { useNarrowViewport } from '../hooks/use-narrow-viewport';
import { useExpandAllToggle, getInitialExpanded } from '../hooks/useExpandAllToggle';
import { ChevronIcon } from './Icons';
import { useOpenFilepath } from '../hooks/useOpenFilepath';
import { useIsWatchedChat } from '../state/watch-state';
import { ArtifactThumbnail } from './ArtifactThumbnail';
import { matchSessionArtifact } from './filepath-match';
import { asString } from '../utils/tool-input';
import { isSendUserLinkToolName } from '../../shared/send-user-link';
import { FieldError, Tooltip } from './ui';

export const SENT_FILES_TOOL = 'SendUserFile';

/** A document the assistant made is handed over like a sent file, once it exists. Until then (asking, working,
 *  failed) it stays an ordinary tool card. */
export function isMadeDocument(tool: ToolCallState): boolean {
  return tool.toolName === 'MakeDocument' && tool.status === 'complete';
}

export function isSentFilesTool(tool: ToolCallState | undefined): tool is ToolCallState {
  return !!tool && (tool.toolName === SENT_FILES_TOOL || isMadeDocument(tool));
}

/** Two names: `SendUserLink` from YouCoded's harness and `mcp__youcoded__SendUserLink`
 *  for Claude Code sessions. isSendUserLinkToolName matches exactly, no wildcard. */
export function isSentLinksTool(tool: ToolCallState | undefined): tool is ToolCallState {
  return !!tool && isSendUserLinkToolName(tool.toolName);
}

/** The `files` argument, tolerant of the model sending a single string. Tool
 *  inputs are untyped JSON — never trust the shape (see utils/tool-input). */
function sentFilePaths(input: Record<string, unknown>): string[] {
  const raw = input.files;
  if (Array.isArray(raw)) return raw.filter((f): f is string => typeof f === 'string' && f.length > 0);
  const single = asString(raw) || asString(input.file) || asString(input.file_path);
  return single ? [single] : [];
}

export interface SentLink {
  url: string;
  label?: string;
}

/** The `links` argument: an array of `{url, label?}` objects. Tolerant like
 *  sentFilePaths — a bare string url is accepted, a label is optional. */
export function sentLinks(input: Record<string, unknown>): SentLink[] {
  const raw = input.links;
  if (!Array.isArray(raw)) return [];
  const out: SentLink[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.length > 0) {
      out.push({ url: item });
    } else if (item && typeof item === 'object') {
      const url = (item as Record<string, unknown>).url;
      if (typeof url === 'string' && url.length > 0) {
        const label = (item as Record<string, unknown>).label;
        out.push({ url, label: typeof label === 'string' && label.length > 0 ? label : undefined });
      }
    }
  }
  return out;
}

/** Open a URL in the system browser. Only on a user click, never by the model. */
export function openExternalUrl(url: string): void {
  void Promise.resolve(window.claude?.shell?.openExternal?.(url)).catch((e) => announceFailed('open the link', e));
}

function basename(fp: string): string {
  const parts = fp.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || fp;
}

function parentDir(fp: string): string {
  const norm = fp.replace(/\\/g, '/');
  const parts = norm.split('/').filter(Boolean);
  const dir = parts.slice(0, -1).join('/');
  // Keep the leading slash: "tmp/scratch/" would read as a folder in the project.
  return norm.startsWith('/') && dir ? '/' + dir : dir;
}

function isAbsolute(p: string): boolean {
  return /^([a-zA-Z]:\/|\/|~)/.test(p.replace(/\\/g, '/'));
}

/** Best-effort absolute path: join a relative path onto the session cwd. Used
 *  for the right-click menu (data-file-path) and the untracked-file stand-in. */
function resolveAbsolute(p: string, cwd?: string): string {
  const norm = p.replace(/\\/g, '/');
  if (isAbsolute(norm) || !cwd) return norm;
  return cwd.replace(/[\\/]+$/, '') + '/' + norm.replace(/^\.\//, '');
}

/** A throwaway ArtifactRecord for an untracked file, only to feed the thumbnail. Never persisted. */
function standInRecord(absPath: string): ArtifactRecord {
  return {
    id: absPath,
    path: basename(absPath),
    kind: 'external',
    absolutePath: absPath,
    lastModified: '',
    status: 'active',
    versions: [],
    comments: [],
    tags: [],
  };
}

interface SentFileTileProps {
  path: string;
  sessionId: string;
  status: ToolCallState['status'];
  /** The tool's own error text when 'failed', shown verbatim: never guess a reason. */
  error?: string;
  narrow: boolean;
  /** Tile background utility. Default bg-well lifts a tile off the bubble;
   *  a tile nested inside a bg-well card passes bg-inset to alternate. */
  tileBg?: string;
  /** Filmstrip tiles: the whole tile is the click target and width is scarce,
   *  so the "Open" button collapses to its arrow glyph and the name gets the
   *  full row. */
  compact?: boolean;
}

function SentFileTile({ path, sessionId, status, error, narrow, tileBg = 'bg-well', compact = false }: SentFileTileProps) {
  const open = useOpenFilepath(sessionId);
  const watched = useIsWatchedChat(sessionId);
  // Narrow selectors: redraw only for this session's cwd or file list.
  const cwd = useArtifactSelectorOptional((s) => s.sessionCwd?.[sessionId]);
  const sessionArts = useArtifactSelectorOptional((s) => s.sessionArtifacts?.[sessionId]);
  const abs = resolveAbsolute(path, cwd);

  const matched = useMemo(
    () => matchSessionArtifact(sessionArts ?? [], abs, cwd),
    [sessionArts, abs, cwd],
  );
  const tracked = matched;
  const record = tracked ?? standInRecord(abs);
  // Internal records resolve relative to the session's project; externals
  // carry their own absolutePath and ignore projectPath.
  const projectPath = record.kind === 'internal' ? (cwd ?? '') : '';

  const labelPath = tracked?.kind === 'internal' ? tracked.path : path;
  const name = basename(labelPath);
  const dir = parentDir(labelPath);
  const failed = status === 'failed';
  const sending = status === 'running' || status === 'awaiting-approval';

  const meshFile = useProjectFile(cwd, abs);
  const away = meshFile && !meshFile.hasOld ? meshFile : undefined;
  return (
    <Tooltip text={failed ? (error ? `${path} — ${error}` : path) : `Open ${name}`}>
    <button
      type="button"
      onClick={() => { void open(path); }}
      // A failed tile gives the tool's reason or none; never invent one.
      // Lets the right-click menu recover the real path.
      data-file-path={abs || undefined}
      data-testid="sent-file-tile"
      className={`group flex flex-col w-full min-w-0 text-left rounded-lg ${tileBg} border border-edge hover:border-fg-muted overflow-hidden transition-colors ${failed ? 'opacity-70' : ''}`}
    >
      <div className={`relative w-full ${narrow ? 'h-16' : 'h-28'} border-b border-edge`}>
        {away ? <div className="w-full h-full flex flex-col"><BigThumb file={away} small={narrow} /></div> : <ArtifactThumbnail
          artifact={record}
          projectPath={projectPath}
          bgClass="bg-canvas"
          className="w-full h-full"
          skipRead={watched}
        />}
        {meshFile?.hasOld && <BigCorner file={meshFile} />}
        {sending && (
          // Not confirmed yet: don't look finished.
          <div className="absolute inset-0 flex items-center justify-center bg-canvas/70 text-2xs font-medium text-fg-muted animate-pulse">
            Sending…
          </div>
        )}
        {/* FieldError, not coloured body text */}
        {failed && (
          <div className="absolute inset-0 flex items-center justify-center bg-canvas/80">
            <FieldError as="span" size="2xs">Couldn’t send</FieldError>
          </div>
        )}
      </div>
      <div className="flex items-center gap-2 px-2.5 py-2 min-w-0">
        <span className="flex-1 min-w-0">
          <span className="block text-sm-tight font-semibold text-fg truncate">{name}</span>
          {away && bigLine(away) ? <span className="block text-2xs text-fg-muted truncate">{bigLine(away)}</span> : dir && <span className="block text-2xs font-mono text-fg-muted truncate">{dir}/</span>}
        </span>
        {!away && <span className={`shrink-0 inline-flex items-center gap-1 text-2xs font-semibold text-fg-2 border border-edge group-hover:border-fg-muted rounded-md transition-colors ${compact ? 'p-1 self-start' : 'px-2 py-1'}`} aria-label="Open">
          {!compact && 'Open'}
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M7 7h10v10" />
            <path d="M7 17 17 7" />
          </svg>
        </span>}
      </div>
    </button>
    </Tooltip>
  );
}

// A link glyph — a globe, distinct from the file/document glyph.
function LinkGlyph({ className = 'w-3.5 h-3.5' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="10" />
      <line x1="2" y1="12" x2="22" y2="12" />
      <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
    </svg>
  );
}

/** A tile for a URL: the whole tile opens it in the system browser, only on a user click. */
function SentLinkTile({ link, status, error, narrow, compact = false }: {
  link: SentLink;
  status: ToolCallState['status'];
  error?: string;
  narrow: boolean;
  compact?: boolean;
}) {
  const failed = status === 'failed';
  // With a label: label over URL. Without: host over path. An unparseable URL only
  // appears while the call is still in flight.
  let title = link.label ?? link.url;
  let sub = link.label ? link.url : '';
  if (!link.label) {
    try {
      const u = new URL(link.url);
      title = u.host;
      const rest = (u.pathname === '/' ? '' : u.pathname) + u.search + u.hash;
      sub = rest;
    } catch { /* not parseable yet — fall back to the raw string above */ }
  }
  return (
    <Tooltip text={failed ? (error ? `${link.url} — ${error}` : link.url) : `Open ${link.url}`}>
    <button
      type="button"
      onClick={() => { if (!failed) openExternalUrl(link.url); }}
      data-link-url={link.url}
      data-testid="sent-link-tile"
      className={`group flex flex-col w-full min-w-0 text-left rounded-lg bg-inset border border-edge hover:border-fg-muted overflow-hidden transition-colors ${failed ? 'opacity-70' : ''}`}
    >
      <div className={`relative w-full ${narrow ? 'h-16' : 'h-28'} border-b border-edge bg-canvas flex items-center justify-center text-fg-dim`}>
        <LinkGlyph className={narrow ? 'w-7 h-7' : 'w-10 h-10'} />
        {/* FieldError, not coloured body text */}
        {failed && (
          <div className="absolute inset-0 flex items-center justify-center bg-canvas/80">
            <FieldError as="span" size="2xs">Couldn’t send</FieldError>
          </div>
        )}
      </div>
      <div className="flex items-center gap-2 px-2.5 py-2 min-w-0">
        <span className="flex-1 min-w-0">
          <span className="block text-sm-tight font-semibold text-fg truncate">{title}</span>
          {sub && <span className="block text-2xs font-mono text-fg-muted truncate">{sub}</span>}
        </span>
        <span className={`shrink-0 inline-flex items-center gap-1 text-2xs font-semibold text-fg-2 border border-edge group-hover:border-fg-muted rounded-md transition-colors ${compact ? 'p-1 self-start' : 'px-2 py-1'}`} aria-label="Open">
          {!compact && 'Open'}
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M7 7h10v10" />
            <path d="M7 17 17 7" />
          </svg>
        </span>
      </div>
    </button>
    </Tooltip>
  );
}

// The document glyph FilepathToken draws, at header size.
export function FilesGlyph({ className = 'w-3.5 h-3.5' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
    </svg>
  );
}

interface Props {
  /** Every SendUserFile / SendUserLink call in this bubble, in invocation
   *  order. They merge into ONE card: files AND links concatenate, each keeps
   *  its own call's status. */
  tools: ToolCallState[];
  sessionId: string;
}

export function DeliverablesCard({ tools, sessionId }: Props) {
  const narrow = useNarrowViewport();
  const slim = useCompactSurface()?.tools === 'slim';
  // Closed by default; getInitialExpanded follows an active Ctrl+O expand/collapse-all.
  // Track WHICH calls failed, not whether any did: the card merges many calls and
  // a failure must never hide in a collapsed card, including a second one after
  // the user collapsed it.
  const failedIds = useMemo(
    () => tools.filter((t) => t.status === 'failed').map((t) => t.toolUseId),
    [tools],
  );
  const hasFailure = failedIds.length > 0;
  const [open, setOpen] = useState(() => getInitialExpanded(hasFailure));
  // Ids already surfaced, so an explicit collapse sticks. A ref: recording them
  // must not re-render.
  const surfacedFailedIds = useRef<Set<string>>(new Set(failedIds));
  // A string key: `failedIds` is a new array every render.
  const failedIdsKey = failedIds.join(',');
  useEffect(() => {
    const hasNewFailure = failedIds.some((id) => !surfacedFailedIds.current.has(id));
    if (hasNewFailure) setOpen(true);
    surfacedFailedIds.current = new Set(failedIds);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [failedIdsKey]);
  useExpandAllToggle(() => setOpen(true), () => setOpen(false));

  // Files and links merge into ONE strip in CALL order. The index is in the key
  // because one call can send the same path twice.
  const entries = useMemo(
    () => tools.flatMap((tool) => [
      ...sentFilePaths(tool.input).map((path, i) => ({ kind: 'file' as const, path, status: tool.status, error: tool.error, key: `${tool.toolUseId}:f${i}:${path}` })),
      ...sentLinks(tool.input).map((link, i) => ({ kind: 'link' as const, link, status: tool.status, error: tool.error, key: `${tool.toolUseId}:l${i}:${link.url}` })),
    ]),
    [tools],
  );
  // Failures list the tool's own words, one line per call.
  const failures = useMemo(
    () => tools.filter((t) => t.status === 'failed' && t.error).map((t) => ({ key: t.toolUseId, text: t.error as string })),
    [tools],
  );
  const captions = useMemo(
    () => tools.map((t) => asString(t.input.caption)).filter((c): c is string => !!c),
    [tools],
  );

  if (entries.length === 0 && captions.length === 0) return null;

  // One caption rides the header; several stack under the strip so none is lost.
  const headerCaption = captions.length === 1 ? captions[0] : '';
  const footCaptions = captions.length > 1 ? captions : [];

  return (
    // slim: the buddy window draws the closed card as one borderless line.
    <div className={slim ? 'mt-1 overflow-hidden' : 'mt-2 rounded-lg border border-edge bg-well overflow-hidden'} data-testid="deliverables-card">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className={`w-full flex items-center gap-2 text-left transition-colors ${slim ? 'py-0.5 hover:text-fg' : 'px-3 py-1.5 hover:bg-inset/50'}`}
      >
        <FilesGlyph className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
        {!slim && <span className="text-fg-faint text-xs select-none">|</span>}
        <span className="text-xs font-semibold text-fg-2">Deliverables</span>
        <span className="text-2xs font-mono text-fg-muted">{entries.length}</span>
        <span className="flex-1 min-w-0 text-2xs text-fg-muted truncate text-right">{headerCaption}</span>
        <ChevronIcon className="w-3.5 h-3.5 shrink-0 text-fg-muted" expanded={open} />
      </button>
      {open && (
        <>
          <div className="relative">
            {/* The app's one CSS-only scroll fade. */}
            <div className="scroll-mask-x flex gap-2 overflow-x-auto px-2 pb-2" data-testid="deliverables-strip">
              {entries.map((e) => (
                <div key={e.key} className={`${narrow ? 'w-44' : 'w-56'} shrink-0`}>
                  {e.kind === 'file' ? (
                    <SentFileTile path={e.path} sessionId={sessionId} status={e.status} error={e.error} narrow={narrow} tileBg="bg-inset" compact />
                  ) : (
                    <SentLinkTile link={e.link} status={e.status} error={e.error} narrow={narrow} compact />
                  )}
                </div>
              ))}
            </div>
          </div>
          {footCaptions.map((c, i) => (
            <p key={i} className="px-3 pb-2 -mt-0.5 text-2xs text-fg-muted">{c}</p>
          ))}
          {/* FieldError, not coloured body text */}
          {failures.map((f) => (
            <div key={f.key} className="px-3 pb-2 -mt-0.5">
              <FieldError as="p" size="2xs" className="whitespace-pre-line">{f.text}</FieldError>
            </div>
          ))}
        </>
      )}
    </div>
  );
}
