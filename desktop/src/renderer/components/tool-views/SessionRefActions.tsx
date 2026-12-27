// The details / Preview / Resume buttons shared by every search-result surface, so disabled states read alike.
import { useState } from 'react';
import { useOpening } from '../mesh/chat-opening';
import { meshKindOf } from '../../../shared/mesh-chat-kind';
import { Button } from '../ui';
import { TagGlyph } from '../tags/glyphs';
import SessionRefDetails from './SessionRefDetails';
import { COPY, type ResolvedConversation } from '../../../shared/chatsearch-refs';
import type { ModelBinding } from '../../../shared/provider-types';

type Ok = Extract<ResolvedConversation, { status: 'ok' }>;

export function resumeBlockedReason(c: Ok): string | null {
  // No transcript: Resume reads the same file as Preview.
  if (c.tombstone) return COPY.previewTombstone;
  if (c.missingProject) return COPY.resumeMissingProject;
  if (c.notSyncedYet) return COPY.resumeNotSynced;
  return null;
}
function requestPreview(c: Ok): void {
  window.dispatchEvent(new CustomEvent('youcoded:preview-session', { detail: { provider: c.provider, id: c.id, title: c.title } }));
}
/** From the preview header's popover; rows pass none. */
export interface ResumeOptions { model?: string; dangerous?: boolean; binding?: ModelBinding }

export function requestResume(c: Ok, opts?: ResumeOptions): void {
  // App.tsx calls handleResumeSession with these.
  window.dispatchEvent(new CustomEvent('youcoded:resume-session', {
    detail: {
      claudeSessionId: c.id, projectSlug: c.projectSlug, projectPath: c.projectPath, provider: c.provider,
      model: opts?.model, dangerous: opts?.dangerous, binding: opts?.binding,
    },
  }));
}

export default function SessionRefActions({ conversation, size = 'sm', onTags }: { conversation: Ok; size?: 'sm' | 'md'; onTags?: (labels: string[]) => void }) {
  // Mounted on first press: a card of ten rows must not read ten sets of tags and notes.
  const [details, setDetails] = useState<'open' | 'closed' | null>(null);
  const blocked = resumeBlockedReason(conversation);
  const native = conversation.provider === 'native';
  const opening = useOpening(`${meshKindOf(conversation.provider)}:${conversation.id}`);
  return (
    <div className="flex items-center gap-1.5 shrink-0">
      <Button
        variant="ghost"
        size={size === 'md' ? 'icon' : 'icon-sm'}
        aria-label={`Organize ${conversation.title || COPY.untitled}`}
        aria-haspopup="dialog"
        title="Session details"
        onClick={() => setDetails('open')}
      >
        <TagGlyph className="w-4 h-4" />
      </Button>
      {details && <SessionRefDetails conversation={conversation} open={details === 'open'} onClose={() => setDetails('closed')} onTags={onTags} />}
      <Button
        variant="secondary"
        size={size}
        disabled={conversation.tombstone}
        title={conversation.tombstone ? COPY.previewTombstone : COPY.previewHint}
        onClick={() => requestPreview(conversation)}
      >
        {COPY.preview}
      </Button>
      <Button
        variant="primary"
        size={size}
        disabled={!!blocked || opening}
        title={blocked ?? (native ? COPY.resumeNativeHint : COPY.resumeHint)}
        onClick={() => requestResume(conversation)}
      >
        {opening ? 'Resuming…' : native ? COPY.resumeNative : COPY.resume}
      </Button>
    </div>
  );
}
