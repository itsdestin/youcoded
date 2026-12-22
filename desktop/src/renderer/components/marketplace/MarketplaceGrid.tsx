// Grid for search results and the bottom catalog: columns from 640px, compact rows below.
// Switched in JS so the card can swap layouts without rendering both.

import React, { isValidElement, cloneElement, Children } from "react";
import { useNarrowViewport } from "../../hooks/use-narrow-viewport";

interface Props {
  children: React.ReactNode;
  dense?: boolean;
  // Its own item, never via `children`, or the compact clone would stamp `compact` on it.
  sentinel?: React.ReactNode;
}

export default function MarketplaceGrid({ children, dense, sentinel }: Props) {
  const compact = useNarrowViewport();

  const childrenWithCompact = compact
    ? Children.map(children, (child) => {
        if (!isValidElement(child)) return child;
        return cloneElement(child as React.ReactElement<{ compact?: boolean }>, { compact: true });
      })
    : children;

  // `dense` is a no-op kept for callers.
  void dense;
  if (compact) {
    return (
      <div className="flex flex-col gap-2">
        {childrenWithCompact}
        {sentinel}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-3">
      {childrenWithCompact}
      {sentinel}
    </div>
  );
}
