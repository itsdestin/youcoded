// Asks for the model when Resume is pressed where there is no picker. Never
// resumes without a pick, offers only that runtime's models; Cancel drops it.
import { useState } from 'react';
import { Button, Dialog } from './ui';
import ModelPicker from './model/ModelPicker';
import type { ModelBinding } from '../../shared/provider-types';

export function ResumeModelDialog({ binding, onBinding, onCancel, onResume, onManageModels, hostLists }: {
  binding: ModelBinding | null;
  onBinding: (binding: ModelBinding) => void;
  onCancel: () => void;
  onResume: (binding: ModelBinding) => Promise<void>;
  /** Absent with `hostLists`: the other device's providers are not managed from here. */
  onManageModels?: () => void;
  /** Another device's models, for a chat about to run there. */
  hostLists?: React.ComponentProps<typeof ModelPicker>['hostLists'];
}) {
  const [resuming, setResuming] = useState(false);
  return (
    <Dialog
      screen="chat/resume/pick-model" open
      // Dismissal stays suppressed while the resume is in flight.
      onClose={() => { if (!resuming) onCancel(); }}
      // No card: the dropdown and buttons sit bare.
      size="panel" title="Choose a model to resume with" busy={resuming}
    >
      <div className="flex flex-col gap-3"><ModelPicker
        value={binding ? { runtime: 'native', providerId: binding.providerId, modelId: binding.modelId } : null}
        onSelect={(c) => { if (c.runtime === 'native') onBinding({ providerId: c.providerId, modelId: c.modelId }); }}
        includeClaude={false}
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
          disabled={!binding || resuming}
          onClick={async () => {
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
