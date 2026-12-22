import { useState, useEffect, useMemo } from 'react';
import { useSkills } from '../state/skill-context';
import { useEscClose } from '../hooks/use-esc-close';
import { Button, Dialog, FieldError } from './ui';

interface ShareSheetProps {
  skillId: string;
  onClose: () => void;
}

export default function ShareSheet({ skillId, onClose }: ShareSheetProps) {
  const { installed, publish } = useSkills();

  const skill = useMemo(() => installed.find((s) => s.id === skillId), [installed, skillId]);

  const [publishing, setPublishing] = useState(false);
  const [prUrl, setPrUrl] = useState<string | null>(null);
  const [publishError, setPublishError] = useState<string | null>(null);

  useEscClose(true, onClose);

  const handlePublish = async () => {
    setPublishing(true);
    setPublishError(null);
    try {
      const result = await publish(skillId);
      setPrUrl(result.prUrl);
    } catch (err: any) {
      setPublishError(err?.message || 'Failed to publish');
    } finally {
      setPublishing(false);
    }
  };

  return (
    // Overlay layer L2 — theme-driven via Scrim/OverlayPanel.
    <>
      <Dialog
        open
        onClose={onClose}
        size="prompt"
        aria-label="Share"
        scrollBody={false}
        className="p-5"
        screen="marketplace/share"
      >
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-bold text-fg">
            Share{skill ? `: ${skill.displayName}` : ''}
          </h3>
          <button onClick={onClose} className="text-fg-muted hover:text-fg text-lg leading-none">
            &times;
          </button>
        </div>

        {/* Publish section */}
        <div>
          {prUrl ? (
            <div className="text-center">
              {/* Neutral, not green. The state family's rule is that errors are
                  neutral cards rather than red boxes (design rule 6) — success
                  gets the same treatment for the same reason. The word
                  "successfully" carries the meaning, and the accent PR link
                  below already draws the eye. Also retires a raw #4CAF50 that
                  no contrast audit could see, and that was weak on Crème. */}
              <p className="text-xs text-fg font-medium mb-1">Published successfully!</p>
              <a
                href={prUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs text-accent hover:underline break-all"
              >
                {prUrl}
              </a>
            </div>
          ) : (
            <>
              <Button
                onClick={handlePublish}
                disabled={publishing}
                className="w-full py-2.5"
              >
                {publishing ? 'Publishing...' : 'Publish to Marketplace'}
              </Button>
              {/* FieldError: the design guide's error line */}
              {publishError && (
                <FieldError as="p" className="text-center mt-2">{publishError}</FieldError>
              )}
            </>
          )}
        </div>
      </Dialog>
    </>
  );
}
