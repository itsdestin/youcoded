// ConversationPreview — a past conversation opened from Project View, laid out like the Resume
// browser's preview (name, tags, SessionPreviewPane, then ResumeOptionsForm).
// It never starts a session itself: only the Resume button does, through `onResume`.
import { useMemo, useState, useEffect } from 'react';
import type { PastSession } from '../../../shared/types';
import { ProjectDetailOverlay } from './ProjectDetailOverlay';
import SessionPreviewPane from '../SessionPreviewPane';
import SessionRenameDialog from '../SessionRenameDialog';
import { Button, Dialog, EmptyState, ErrorState } from '../ui';
import { DeviceChip, DownloadLine, meshPreviewWords, resumeRoute } from '../MeshChatBits';
import { TagGlyph } from '../tags/glyphs';
import { SessionDetails } from '../tags/SessionDetails';
import { SessionCardTags, SessionCardMeta, CompleteToggle } from '../SessionCardDetails';
import { useResumeOptions, ResumeOptionsForm, type ResumeHandler } from '../ResumeOptions';
import { usePreviewMeta } from '../../hooks/usePreviewMeta';
import { useTagRegistry } from '../../hooks/useTagRegistry';
import { namingApi } from '../assistant-settings/naming-api';
import { useRenamedSessions } from '../assistant-settings/use-renamed-sessions';
import { COPY, previewLaneFor } from '../../../shared/chatsearch-refs';
import { ScreenMark } from '../../shoot-mode';

interface ConversationPreviewProps {
  session: PastSession;
  onClose: () => void;
  onResume: ResumeHandler;
  /** A chat another device runs or holds is resumed the way Resume does it (watch it, or Resume's own popup). `watch`: it can be opened at once. */
  onResumeElsewhere?: (chatId: string, watch: boolean) => void;
  defaultModel?: string;
  defaultSkipPermissions?: boolean;
}

export function ConversationPreview({ session, onClose, onResume, onResumeElsewhere, defaultModel, defaultSkipPermissions }: ConversationPreviewProps) {
  const registry = useTagRegistry();
  // Read per conversation: the Projects list carries no tags or notes.
  const meta = usePreviewMeta(session.sessionId);
  const options = useResumeOptions(defaultModel, defaultSkipPermissions);
  const [renaming, setRenaming] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);

  const sources = useMemo(() => ({ [session.sessionId]: session.name }), [session.sessionId, session.name]);
  const renamed = useRenamedSessions(sources);
  const name = renamed[session.sessionId] ?? session.name ?? '';

  // The list's flags stand in until the meta read lands.
  const row: PastSession = {
    ...session,
    name,
    flags: meta.loading ? session.flags : { ...session.flags, ...meta.flags },
    tags: meta.tags,
    note: meta.note || undefined,
  };

  // Start the model picker on the model this conversation last used.
  useEffect(() => {
    options.resetFor(session);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- resetFor is redefined every render; the row is what changes.
  }, [session.sessionId]);


  // Renames on click, like the Resume card; plain text without the naming service.
  const title = namingApi() ? (
    <Button
      variant="ghost"
      size="sm"
      className="group inline-flex max-w-full items-center justify-start gap-1.5 min-w-0 -ml-2 px-2 py-1 rounded-md cursor-text hover:bg-well transition-colors"
      aria-label={`Rename ${name || COPY.untitled}`}
      aria-haspopup="dialog"
      onClick={() => setRenaming(true)}
    >
      <span className="truncate font-semibold text-fg decoration-dotted underline-offset-[3px] underline decoration-fg-muted">{name || 'Untitled'}</span>
      <span className="text-fg-muted shrink-0">
        <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M12 20h9" />
          <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
        </svg>
      </span>
    </Button>
  ) : (name || 'Untitled');

  // Tag then Complete (outermost), in the Resume card's order.
  const tools = (
    <div className="relative flex items-center">
      <button
        type="button"
        onClick={() => setSheetOpen((o) => !o)}
        aria-label={`Organize ${name || COPY.untitled}`}
        aria-haspopup="dialog"
        aria-expanded={sheetOpen}
        className={`px-1 py-1.5 rounded-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
          sheetOpen ? 'text-fg' : 'text-fg-faint hover:text-fg-2'
        }`}
      >
        <TagGlyph className="w-4 h-4" />
      </button>
      <CompleteToggle
        done={!!row.flags?.complete}
        name={name || COPY.untitled}
        onToggle={(next) => void meta.toggleFlag('complete', next)}
        className="px-1 py-1.5"
      />
      {/* The shared session-details popup. */}
      <Dialog noScreen="Session details again, from a project preview; photographed as chat/resume/organize" open={sheetOpen} onClose={() => setSheetOpen(false)} title="Session details" size="panel">
        {/* An unreadable note is reported, never opened empty: a save writes the whole note. */}
        {meta.unreadable ? (
          <ErrorState
            variant="inline"
            message={`Couldn't load this conversation's tags and note: ${meta.unreadable}`}
            onRetry={meta.reload}
          />
        ) : (
          <SessionDetails
            name={name || COPY.untitled}
            chat={{ sessionId: session.sessionId, provider: session.provider, projectSlug: session.projectSlug }}
            lastActive={session.lastModified}
            onRename={namingApi() ? () => { setSheetOpen(false); setRenaming(true); } : undefined}
            appliedIds={new Set(meta.tags)}
            onToggleTag={(id, next) => void meta.toggleTag(id, next)}
            registry={registry}
            note={meta.note}
            onNote={(text) => void meta.saveNote(text)}
            pin={{ pinned: !!row.flags?.priority, onPin: (next) => void meta.toggleFlag('priority', next) }}
            complete={{ done: !!row.flags?.complete, onComplete: (next) => void meta.toggleFlag('complete', next) }}
          />
        )}
      </Dialog>
    </div>
  );

  const lane = previewLaneFor(session.provider);
  const fact = session.mesh;
  const route = resumeRoute(fact);
  // Resume's own rule: a chat run elsewhere, or (for one this device runs) a project that is not on this device.
  const elsewhere = !!fact && (route !== 'normal' || (!!session.missingProject && fact.runtime !== 'antigravity'));
  const device = fact ? <DeviceChip fact={fact} /> : undefined;
  return (
    <>
      <ProjectDetailOverlay title={title} onClose={onClose} tools={tools}>
        <ScreenMark name="projects/conversations/preview" />
        <div className="flex h-full min-h-0 flex-col preview-backdrop">
          <div className="relative min-h-0 flex-1">
            {/* A chat that is not all here yet says so, as Resume does. */}
            {fact && fact.contents !== 'here' && <div className="absolute inset-0 flex items-center justify-center px-8 pointer-events-none"><EmptyState message={meshPreviewWords(fact)} /></div>}
            {lane ? (
            <SessionPreviewPane
              // See previewLaneFor in shared/chatsearch-refs.ts.
              provider={lane}
              id={session.sessionId}
              title={name}
              projectSlug={session.projectSlug}
              backdrop={false}
            />
            ) : null}
          </div>
          {/* The Resume browser's action card, with tags and details (and so the date) on top. */}
          <div className="shrink-0 p-3 pt-0">
            <div className="rounded-lg border border-edge bg-panel shadow-[0_4px_16px_rgba(0,0,0,0.18)]">
              <div className="px-3 pt-2.5">
                <SessionCardTags session={row} tagsById={registry.byId} className="mb-1" />
                <SessionCardMeta session={row} showProject={false} device={device} />
              </div>
              <ResumeOptionsForm
                session={row}
                options={options}
                onResume={() => { if (elsewhere && onResumeElsewhere) onResumeElsewhere(fact.chatId, route === 'watch'); else void options.resume(row, onResume); }}
                flush
                instead={fact && !fact.isThisDevice && fact.contents === 'arriving' ? <DownloadLine fact={fact} /> : undefined}
              />
            </div>
          </div>
        </div>
      </ProjectDetailOverlay>
      {renaming && <SessionRenameDialog id={session.sessionId} name={name} onClose={() => setRenaming(false)} />}
      {options.dialog}
    </>
  );
}
