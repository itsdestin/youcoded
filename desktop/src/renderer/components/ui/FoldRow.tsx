import React, { useState } from 'react';
import { SettingRow } from './SettingRow';
import { CARD_LEVEL_1 } from './cardLevels';

/**
 * Anything that opens in place (log, advanced options, error details): a setting row with a
 * turning arrow on the RIGHT, its content inside the same box. Controlled when the caller must
 * react to opening, else uncontrolled.
 */
export type FoldRowProps = {
  title: React.ReactNode;
  description?: React.ReactNode;
  /** Optional leading icon, as on any setting row (a permission row's kind). */
  icon?: React.ReactNode;
  open?: boolean;
  onToggle?: (next: boolean) => void;
  defaultOpen?: boolean;
  children: React.ReactNode;
  className?: string;
  /** No inner padding. */
  flush?: boolean;
};

export function FoldRow({ title, description, icon, open, onToggle, defaultOpen = false, children, className = '', flush = false }: FoldRowProps) {
  const [inner, setInner] = useState(defaultOpen);
  const isOpen = open ?? inner;
  const toggle = () => {
    const next = !isOpen;
    if (open === undefined) setInner(next);
    onToggle?.(next);
  };
  // Content opens INSIDE the box; the header row drops its own box and the wrapper carries it.
  return (
    // The WHOLE box lights on header hover, so no hard line cuts across an open card.
    <div className={`${CARD_LEVEL_1} stepped-hover has-[>button:hover]:bg-inset ${className}`.trim()}>
      <SettingRow variant="item" header icon={icon} title={title} description={description} onClick={toggle} expanded={isOpen}
        className="px-3 py-2" />
      {isOpen && <div className={flush ? '' : 'px-3 pt-1 pb-2'}>{children}</div>}
    </div>
  );
}
