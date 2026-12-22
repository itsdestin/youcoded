// Keys pasted for pages, under Settings › Connected accounts: which are saved and who uses
// them. Deleting one cuts off every page using it. A key is never readable by the renderer.
import React, { useEffect, useState } from 'react';
import type { PagesBridge, SavedPageKey } from '../../../shared/pages-types';
import { Button, CARD_LEVEL_1, CARD_LEVEL_2, SectionLabel } from '../ui';

function bridge(): PagesBridge | undefined {
  return (window as unknown as { claude?: { pages?: PagesBridge } }).claude?.pages;
}

export function SavedPageKeys() {
  const [keys, setKeys] = useState<SavedPageKey[] | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    // An older or disconnected computer rejects; the section stays hidden.
    void bridge()?.savedKeys?.().then((k) => { if (live) setKeys(k); }).catch(() => { /* benign: section stays hidden */ });
    return () => { live = false; };
  }, []);
  if (!keys || keys.length === 0) return null;

  // Identified by service AND address: two keys can share a name.
  const rowId = (k: SavedPageKey) => `${k.service}|${k.address}`;
  const remove = async (k: SavedPageKey) => {
    // A failed delete still closes the confirmation.
    try {
      const next = await bridge()?.deleteSavedKey?.(k.service, k.address);
      if (next) setKeys(next);
    } catch { /* benign: list stays as it was */ } finally {
      setConfirming(null);
    }
  };

  return (
    <section data-saved-page-keys>
      <SectionLabel className="mb-2">Keys saved for Pages</SectionLabel>
      <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
      {keys.map((k) => (
        <div key={rowId(k)} className={`${CARD_LEVEL_2} p-3 space-y-3`}>
          <div className="flex items-center gap-3">
            <div className="flex-1 min-w-0">
              <div className="text-xs text-fg font-medium">{k.service} <span className="text-fg-muted font-normal">· {k.address}</span></div>
              <div className="text-3xs text-fg-muted">
                {k.usedBy.length === 0 ? 'No page uses this key.' : `Used by ${k.usedBy.map((p) => p.name).join(', ')}.`}
              </div>
            </div>
            {confirming !== rowId(k) && (
              <Button variant="secondary" size="sm" className="shrink-0" onClick={() => setConfirming(rowId(k))}>Delete</Button>
            )}
          </div>
          {confirming === rowId(k) && (
            <div className="space-y-2">
              <p className="text-2xs text-fg-2 leading-relaxed">
                This deletes the key from this computer and stops {k.usedBy.length === 1 ? 'that page' : 'those pages'} using it. It does not cancel the key with {k.service}; do that on their website if you need to.
              </p>
              <div className="flex items-center justify-end gap-2">
                <Button variant="secondary" size="sm" onClick={() => setConfirming(null)}>Never mind</Button>
                <Button variant="danger" size="sm" onClick={() => { void remove(k); }}>Delete key</Button>
              </div>
            </div>
          )}
        </div>
      ))}
      </div>
    </section>
  );
}
