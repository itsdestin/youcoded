// The heading row every Projects tab opens with: heading (optional description UNDER it) on the
// left, tools on the right.
import React from 'react';

// 16px medium: between the 18px Large and the 12px small label.
export function TabHeading({ children, description, action }: {
  children: React.ReactNode;
  description?: React.ReactNode;
  /** Right-aligned tools: the file view switch, an info button. */
  action?: React.ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-3 px-1 shrink-0 min-w-0">
      <div className="min-w-0">
              {/* No heading while a search flattens the Files tree; the tools stay put. */}
        {children == null ? null : (
          <h2 className="text-base font-medium text-fg flex items-center gap-1.5 flex-wrap min-w-0">{children}</h2>
        )}
        {description && <p className="text-xs text-fg-muted mt-0.5">{description}</p>}
      </div>
      {action && <div className="shrink-0 flex items-center gap-0.5">{action}</div>}
    </div>
  );
}
