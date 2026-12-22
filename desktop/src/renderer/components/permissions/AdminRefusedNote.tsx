import React from 'react';
import type { ToolCallState } from '../../../shared/types';
import { Callout } from '../ui';
import { ADMIN_REFUSED_CARD_LINE, ADMIN_REFUSED_MODEL_MARKER } from '../../../shared/admin-password-copy';

/**
 * YouCoded turned down this command's admin password request. Read from the saved result, so it
 * survives reloads and reaches a phone.
 */
export function AdminRefusedNote({ tool }: { tool: ToolCallState }) {
  // Failed commands save to `error`, successful ones to `response`.
  const saved = `${tool.response ?? ''}\n${tool.error ?? ''}`;
  if (tool.toolName !== 'Bash' || !saved.includes(ADMIN_REFUSED_MODEL_MARKER)) return null;
  return (
    <div data-testid="admin-refused-note">
      <Callout tone="warning">{ADMIN_REFUSED_CARD_LINE}</Callout>
    </div>
  );
}
