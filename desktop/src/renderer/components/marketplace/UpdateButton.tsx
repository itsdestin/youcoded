// The "Update" button for the marketplace card and detail overlay. It stops propagation (cards
// are buttons), shows progress, and shows the updater's real error: update calls return
// `{ ok: false, error }` instead of throwing.

import React, { useState } from "react";
import { useMarketplace, installTrackingKey } from "../../state/marketplace-context";
import { Button, FieldError } from "../ui";
import { Tooltip } from '../ui';
import type { ItemUpdate } from '../../../shared/update-available';
import UpdateAskDialog, { announceKept } from './UpdateAskDialog';
import { useOfflineInstall } from './InstallFavoriteCorner';

// No guessed cause (docs/error-message-standards.md).
const NO_REASON = "Update failed. No reason was reported.";

interface Props {
  id: string;
  kind: "skill" | "theme";
  variant?: "pill" | "button";
  block?: boolean;
  primary?: boolean;
}

export default function UpdateButton({ id, kind, variant = "pill", block = false, primary = false }: Props) {
  const mp = useMarketplace();
  const offline = useOfflineInstall(); // an update is a download, like an install
  const [updating, setUpdating] = useState(false);
  // Started from another button (the card under this page, Update all): show it running here too.
  const running = updating || mp.installOps?.get(installTrackingKey(kind, id)) === "update";
  const [error, setError] = useState<string | null>(null);

  // The computer answers with a question when an update adds an ability or would replace the
  // person's own changes.
  const [asking, setAsking] = useState<ItemUpdate | null>(null);

  const run = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (running || offline.disabled) return;
    await apply();
  };

  const apply = async (confirmed?: boolean) => {
    setAsking(null);
    setUpdating(true);
    setError(null);
    try {
      const result: any = await (confirmed ? mp.update(id, kind, true) : mp.update(id, kind));
      if (result?.needsOk) setAsking(result.needsOk);
      else if (result && result.ok === false) setError(result.error || NO_REASON);
      else if (result?.keptCopy) {
        const listed = kind === 'theme' ? mp.themeEntries?.find((t) => t.slug === id)?.name : mp.skillEntries?.find((s) => s.id === id)?.displayName;
        announceKept(asking?.name ?? listed ?? id);
      }
    } catch (err: any) {
      // Repeat it beside the pressed button.
      setError(err?.message || NO_REASON);
    } finally {
      setUpdating(false);
    }
  };

  const label = running ? "Updating…" : "Update";

  return (
    // Clicking the error must not open the card.
    <span
      className={block ? "flex flex-col gap-1 min-w-0" : "inline-flex flex-col items-end gap-0.5 min-w-0"}
      onClick={(e) => e.stopPropagation()}
      // Enter or Space here (or in the dialog) must not also open the card underneath.
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation(); }}
    >
      {variant === "button" ? (
        <Button
          variant={primary ? "primary" : "secondary"}
          size="lg"
          onClick={run}
          disabled={running || offline.disabled}
          title={offline.title ?? (error || undefined)}
        >
          {label}
        </Button>
      ) : (
        <Tooltip text={offline.title ?? error ?? ''}>
          <button
            type="button"
            onClick={run}
            disabled={running}
            aria-disabled={offline.disabled}
            className="relative z-10 shrink-0 text-3xs px-2 py-0.5 rounded-full border border-accent/40 bg-accent/10 text-accent hover:bg-accent/20 disabled:opacity-60 aria-disabled:opacity-60 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {label}
          </button>
        </Tooltip>
      )}
      {asking && <UpdateAskDialog update={asking} onUpdate={() => { void apply(true); }} onClose={() => setAsking(null)} />}
      {/* A long reason wraps under the button: left wide it squeezed the buttons beside it onto two lines. */}
      {error && (
        <FieldError as="span" size="2xs" className={block ? "break-words sm:max-w-64" : "text-right max-w-[16rem] break-words"}>
          {error}
        </FieldError>
      )}
    </span>
  );
}
