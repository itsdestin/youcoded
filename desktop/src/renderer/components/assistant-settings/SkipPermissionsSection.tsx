import React, { useState } from 'react';
import { Button, ConsentRow, Dialog, OneJobCard, OneJobText, SettingRow, Toggle, Tooltip } from '../ui';
import { useScreenOpen } from '../../shoot-mode';

// The Skip permissions switch in Assistant settings → Permissions. Turning it ON needs a
// dialog with a tick box; turning it OFF is immediate. The wording is the owner's; keep it.

export interface PermissionOverrides {
  approveAll: boolean;
  protectedConfigFiles: boolean;
  protectedDirectories: boolean;
  compoundCdRedirect: boolean;
  compoundCdGit: boolean;
}

export default function SkipPermissionsSection({ defaults, onDefaultsChange }: {
  defaults: { skipPermissions: boolean };
  onDefaultsChange: (updates: { skipPermissions?: boolean }) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [accepted, setAccepted] = useState(false);
  useScreenOpen('settings/assistant/permissions/skip-confirm', () => setConfirming(true));

  const close = () => { setConfirming(false); setAccepted(false); };

  return (
    <section>
      <SettingRow
        variant="item"
        title="Enable skip permissions mode?"
        description="Allows you to toggle claude code's --dangerously-skip-permissions flag when creating a session. Claude won't ask before taking action"
        control={
          <Toggle
            checked={defaults.skipPermissions}
            onChange={() => {
              if (defaults.skipPermissions) { onDefaultsChange({ skipPermissions: false }); return; }
              setConfirming(true);
            }}
            tone="danger"
            aria-label="Enable skip permissions mode?"
          />
        }
      />

      <Dialog open={confirming} onClose={close} title="Skip permissions mode" size="panel" layer={3} destructive screen="settings/assistant/permissions/skip-confirm">
        {/* The shared one-job card; the red button is the main action. */}
        <OneJobCard actions={<>
          <Tooltip text={accepted ? '' : 'Tick the box to continue'}>
            <Button
              variant="danger"
              disabled={!accepted}
              onClick={() => { onDefaultsChange({ skipPermissions: true }); close(); }}
            >
              Turn it on
            </Button>
          </Tooltip>
          <Button variant="secondary" onClick={close}>Cancel</Button>
        </>}>
          <OneJobText>
            <p>
              When you begin a session in skip permissions mode, Claude Code will not ask before taking
              actions or running commands. You should be cautious when attempting to use this mode with
              Haiku- or Sonnet-class models.
            </p>
          </OneJobText>
          <ConsentRow checked={accepted} onChange={setAccepted}>
            I understand, and I use Skip permissions at my own risk.
          </ConsentRow>
        </OneJobCard>
      </Dialog>
    </section>
  );
}
