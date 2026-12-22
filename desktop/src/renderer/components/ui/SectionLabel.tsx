import React from 'react';

/**
 * The small section label: 12px medium, muted, normal case. No default margin (callers vary).
 * Guarded screens still on the old eyebrow class: see section-label-canonical-classes.
 */
export function SectionLabel({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  return <h3 className={`text-xs font-medium text-fg-muted ${className}`.trim()}>{children}</h3>;
}
