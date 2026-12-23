import { AppIcon, ThemeMascot } from './Icons';
import { Button } from './ui';

// Shown when another device took over a session: the local CC session is destroyed but its
// tab stays and shows this. A page, not a timeline marker, because SESSION_REMOVE wipes the
// chat state, and a dead session in the normal view could be re-opened or not removed. z-10
// stays below the glass chrome (z-20) so the header stays reachable.

interface Props {
  device?: string;
  onExit: () => void;
  onResume: () => void;
  // Resume would run on the host from a remote browser, so the caller hides it there.
  canResume?: boolean;
}

export default function MovedGate({ device, onExit, onResume, canResume = true }: Props) {
  return (
    <div className="absolute inset-0 z-10 flex flex-col items-center justify-center bg-canvas px-6">
      <ThemeMascot small={false} variant="idle" fallback={AppIcon} className="w-16 h-16 text-fg-dim mb-6" />
      <p className="text-sm text-fg font-medium mb-1">
        This session was taken over on {device ?? 'another device'}.
      </p>
      <p className="text-xs text-fg-muted mb-6 max-w-sm text-center">
        Claude Code ended here when the conversation moved. You can resume it on this
        device, or close it out.
      </p>
      <div className="flex gap-3">
        <Button variant="secondary" size="lg" onClick={onExit} className="py-1.5">
          Exit session
        </Button>
        {canResume && (
          <Button size="lg" onClick={onResume} className="py-1.5">
            Resume on this device
          </Button>
        )}
      </div>
    </div>
  );
}
