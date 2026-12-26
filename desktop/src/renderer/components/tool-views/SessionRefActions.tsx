// The Preview / Resume pair shared by every surface, so disabled states read alike.
import { useOpening } from '../mesh/chat-opening';
import { meshKindOf } from '../../../shared/mesh-chat-kind';
import { Button } from '../ui';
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

export default function SessionRefActions({ conversation, size = 'sm' }: { conversation: Ok; size?: 'sm' | 'md' }) {
  const blocked = resumeBlockedReason(conversation);
  const native = conversation.provider === 'native';
  const opening = useOpening(`${meshKindOf(conversation.provider)}:${conversation.id}`);
  return (
    <div className="flex items-center gap-1.5 shrink-0">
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
