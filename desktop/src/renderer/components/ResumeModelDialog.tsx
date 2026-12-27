// Asks for the model when Resume is pressed where there is no picker. Never
// resumes without a pick, offers only that runtime's models; Cancel drops it.
import { useState } from 'react';
import { Button, Dialog } from './ui';
import ModelPicker from './model/ModelPicker';
import type { ModelBinding } from '../../shared/provider-types';

export function ResumeModelDialog({ binding, onBinding, onCancel, onResume, onManageModels, hostLists, claude, layer }: {
  binding: ModelBinding | null;
  onBinding: (binding: ModelBinding) => void;
  onCancel: () => void;
  onResume: (binding: ModelBinding) => Promise<void>;
  /** Absent with `hostLists`: the other device's providers are not managed from here. */
  onManageModels?: (page?: 'local') => void;
  /** Another device's models, for a chat about to run there. */
  hostLists?: React.ComponentProps<typeof ModelPicker>['hostLists'];
  /** A Claude Code chat: Claude's models are offered instead, and `binding`/`onResume` are not used. */
  claude?: { model: string | null; onModel: (model: string) => void; onResume: () => void };
  /** 3 when it is asked over another popup (the Mesh's "continue here"), which it would otherwise open behind. */
  layer?: 3;
}) {
  const [resuming, setResuming] = useState(false);
  return (
    <Dialog
      screen="chat/resume/pick-model" open
      {...(layer ? { layer } : {})}
      // Dismissal stays suppressed while the resume is in flight.
      onClose={() => { if (!resuming) onCancel(); }}
      // No card: the dropdown and buttons sit bare.
      size="panel" title="Choose a model to resume with" busy={resuming}
    >
      <div className="flex flex-col gap-3"><ModelPicker
        value={claude ? (claude.model ? { runtime: 'claude', alias: claude.model } : null) : binding ? { runtime: 'native', providerId: binding.providerId, modelId: binding.modelId } : null}
        onSelect={(c) => { if (c.runtime === 'native') onBinding({ providerId: c.providerId, modelId: c.modelId }); else if (c.runtime === 'claude') claude?.onModel(c.alias); }}
        includeClaude={!!claude} includeNative={!claude}
        onManageModels={onManageModels}
        {...(hostLists ? { hostLists, runsOn: 'host' as const } : {})}
      />
      <div className="flex justify-end gap-2">
        <Button
          variant="secondary"
          size="lg"
          disabled={resuming}
          onClick={onCancel}
        >
          Cancel
        </Button>
        <Button
          variant="primary"
          size="lg"
          disabled={!(claude ? claude.model : binding) || resuming}
          onClick={async () => {
            if (claude) { claude.onResume(); return; }
            if (!binding) return;
            // Stays open until the create answers, so a failure shows and can be retried.
            setResuming(true);
            await onResume(binding);
            setResuming(false);
          }}
        >
          {resuming ? 'Resuming…' : 'Resume'}
        </Button>
      </div>
      </div>
    </Dialog>
  );
}
