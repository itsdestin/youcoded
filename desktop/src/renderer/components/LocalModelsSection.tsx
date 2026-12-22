// Settings → Local Models: engine controls, the model folders, the Models card
// (LocalModelBrowser.tsx) and detectors for other local apps (Ollama / LM
// Studio). Desktop-only surface —
// the whole section is gated on window.claude.native.supported so production
// builds (native.supported false until Phase 2) render nothing.
//
// Styling mirrors ProvidersSection: plain-word status (never ●◐○ glyphs),
// consequence-gated destructive actions. Card-levels sweep (2026-09-27):
// top-level cards ("Models", "Other local apps") are `CARD_LEVEL_1`
// (`bg-inset/50`); everything nested one level in (RepoCard, LocalModelRow,
// a detected app, a quant option) is `CARD_LEVEL_2` — they used to share the
// SAME `bg-inset/50` as their own parent card, a box wearing its box's look.
import { useState } from 'react';
import EngineCard from './EngineCard';
import { ModelFoldersCard } from './ModelFoldersCard';
import { Button, CARD_LEVEL_1, CARD_LEVEL_2, FieldError } from './ui';
import type { DetectedEndpoint } from '../../shared/model-manager-types';
import { plainMessage } from '../utils/ipc-error';

import { LocalModelBrowser } from './LocalModelBrowser';

export default function LocalModelsSection() {
  // Gate the ENTIRE section on native support (same pattern as ProvidersSection).
  const supported = window.claude?.native?.supported === true;
  if (!supported) return null;

  return (
    <section>
      <div className="space-y-4">
        {/* Engine controls (install / backend / context length). */}
        <EngineCard showDetails />

        {/* Card #333: the folders models are read from (the app's own, plus any the user added - an
            external drive). Above the Models card, which lists what is in them. */}
        <ModelFoldersCard />

        {/* One search-driven browser: installed + recommended by default, then
            filters those AND searches Hugging Face as the user types. Replaces
            the old separate Recommended / Installed / Add-from-HF sections. */}
        <LocalModelBrowser />

        {/* Other local apps (Ollama / LM Studio). */}
        <OtherLocalApps />
      </div>
    </section>
  );
}

// ── Other local apps ──────────────────────────────────────────────────────────

const APP_NAME: Record<DetectedEndpoint['kind'], string> = {
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
};

function OtherLocalApps() {
  const [hits, setHits] = useState<DetectedEndpoint[] | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [added, setAdded] = useState<Record<string, boolean>>({});
  // WHY: an upsert failure used to be a silent no-op — surface it per hit.
  const [addError, setAddError] = useState<Record<string, string>>({});

  const detect = async () => {
    setDetecting(true);
    try { setHits(await window.claude.models.detectEndpoints() as DetectedEndpoint[]); }
    catch { setHits([]); }
    finally { setDetecting(false); }
  };

  const addEndpoint = async (hit: DetectedEndpoint) => {
    // Register the detected server as an openai-compatible provider — the user
    // then manages it in the Providers section above.
    setAddError((prev) => { const n = { ...prev }; delete n[hit.baseUrl]; return n; });
    try {
      await window.claude.providers.upsert({
        type: 'openai-compatible',
        label: hit.label,
        baseUrl: hit.baseUrl,
        enabled: true,
      });
      setAdded((prev) => ({ ...prev, [hit.baseUrl]: true }));
    } catch (e) {
      setAddError((prev) => ({ ...prev, [hit.baseUrl]: plainMessage(e, 'Could not add this endpoint.') }));
    }
  };

  return (
    // Change 25: in-panel row surface — see the "Models" card above.
    // Card-levels sweep: LEVEL-1, same as "Models".
    <div className={`${CARD_LEVEL_1} px-3 py-2.5`}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-fg font-medium">Other local apps</p>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => void detect()}
          disabled={detecting}
          className="shrink-0"
        >
          {detecting ? 'Detecting…' : 'Detect'}
        </Button>
      </div>

      {hits !== null && (
        hits.length === 0 ? (
          <p className="text-2xs text-fg-muted mt-2 px-1">No other local model apps found running.</p>
        ) : (
          <div className="space-y-2 mt-2">
            {hits.map((hit) => {
              const isAdded = hit.alreadyAdded || added[hit.baseUrl];
              return (
                // Card-levels sweep: nested inside "Other local apps" (level-1), so LEVEL-2.
                <div key={hit.baseUrl} className={`${CARD_LEVEL_2} px-3 py-2.5`}>
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="text-xs text-fg">
                        {APP_NAME[hit.kind]} is running on this computer
                        {hit.modelCount != null ? ` (${hit.modelCount} models)` : ''}
                      </p>
                      {isAdded && (
                        <p className="text-3xs text-fg-muted mt-0.5">Added — manage it in Providers above.</p>
                      )}
                      {addError[hit.baseUrl] && (
                        <FieldError as="p" className="mt-0.5">{addError[hit.baseUrl]}</FieldError>
                      )}
                    </div>
                    {!isAdded && (
                      <Button size="sm" onClick={() => void addEndpoint(hit)} className="shrink-0">
                        Add as endpoint
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )
      )}
    </div>
  );
}
