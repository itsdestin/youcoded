// The model to continue a YouCoded-assistant chat with, asked when Resume was pressed somewhere with no picker of its own.
// Never resumes without a pick (the owner's rule), offers only that runtime's models (a chat cannot change runtime), and
// Cancel drops the resume entirely.
import { useState } from 'react';
import { Button, Dialog } from './ui';
import ModelPicker from './model/ModelPicker';
import type { ModelBinding } from '../../shared/provider-types';

export function ResumeModelDialog({ binding, onBinding, onCancel, onResume, onManageModels }: {
  binding: ModelBinding | null;
  onBinding: (binding: ModelBinding) => void;
  onCancel: () => void;
  onResume: (binding: ModelBinding) => Promise<void>;
  onManageModels: () => void;
}) {
  const [resuming, setResuming] = useState(false);
  return (
    <Dialog
      screen="chat/resume/pick-model" open
      // Dismissal stays suppressed while the resume is in flight.
      onClose={() => { if (!resuming) onCancel(); }}
      // WHY no card: the dropdown and buttons sit bare (popup-cards-2#A-4, Destin: "fine as bare dropdown w buttons").
      size="panel" title="Choose a model to resume with" busy={resuming}
    >
      <div className="flex flex-col gap-3"><ModelPicker
        value={binding ? { runtime: 'native', providerId: binding.providerId, modelId: binding.modelId } : null}
        onSelect={(c) => { if (c.runtime === 'native') onBinding({ providerId: c.providerId, modelId: c.modelId }); }}
        includeClaude={false}
        onManageModels={onManageModels}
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
            // Kept open until the create answers: on failure the reason is already on screen, and the person can try again
            // or pick another model instead of facing a blank chat.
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
