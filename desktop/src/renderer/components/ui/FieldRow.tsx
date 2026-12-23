import React from 'react';
import { CARD_LEVEL_1 } from './cardLevels';

/**
 * A wide control: title and hint above, control full width below. SettingRow is for a small
 * control beside the text.
 */
export function FieldRow({ title, hint, children }: { title: string; hint: string; children: React.ReactNode }) {
  return (
    <div className={`${CARD_LEVEL_1} px-3 py-2.5 space-y-1.5`}>
      <div>
        <p className="text-xs font-medium text-fg">{title}</p>
        <p className="text-3xs text-fg-muted">{hint}</p>
      </div>
      {children}
    </div>
  );
}
