// A notice on the screen that raised it, so it never shows in an unrelated chat.
import { NoticeBand } from './NoticeBand';

export interface ScreenNoticeData {
  text: string;
  tone?: 'warn' | 'error';
  retry?: () => void;
  retryLabel?: string;
}

export function ScreenNotice({ notice, onDismiss, className }: { notice: ScreenNoticeData; onDismiss?: () => void; className?: string }) {
  return (
    <NoticeBand
      className={className}
      tone={notice.tone ?? 'error'}
      text={notice.text}
      onDismiss={onDismiss}
      actions={notice.retry ? [{ label: notice.retryLabel ?? 'Try again', primary: true, onClick: notice.retry }] : undefined}
    />
  );
}
