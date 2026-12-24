// Settings → Local Models: engine, model folders, Models card and other local apps. Desktop only.
import { useEffect, useState } from 'react';
import EngineCard from './EngineCard';
import { ModelFoldersCard } from './ModelFoldersCard';
import { Button, CARD_LEVEL_1, CARD_LEVEL_2, ErrorState, FieldError } from './ui';
import type { DetectedEndpoint } from '../../shared/model-manager-types';
import { plainMessage } from '../utils/ipc-error';
import { invalidateProviderTypeCache } from '../hooks/use-provider-type';

import { LocalModelBrowser } from './LocalModelBrowser';

export default function LocalModelsSection({ onProvidersChanged, onCheckAgain }: { onProvidersChanged?: () => void; onCheckAgain?: () => void }) {
  const supported = window.claude?.native?.supported === true;
  if (!supported) return null;

  return (
    <section>
      <div className="space-y-4">
        <EngineCard showDetails />

        <ModelFoldersCard />

        <LocalModelBrowser />

        <OtherLocalApps onAdded={onProvidersChanged} onCheckAgain={onCheckAgain} />
      </div>
    </section>
  );
}

const APP_NAME: Record<DetectedEndpoint['kind'], string> = {
  ollama: 'Ollama',
  lmstudio: 'LM Studio',
};

function OtherLocalApps({ onAdded, onCheckAgain }: { onAdded?: () => void; onCheckAgain?: () => void }) {
  const [hits, setHits] = useState<DetectedEndpoint[] | null>(null);
  const [detecting, setDetecting] = useState(false);
  // A search that failed is not the same as one that found nothing.
  const [failed, setFailed] = useState(false);
  const [addError, setAddError] = useState<Record<string, string>>({});
  // A second press while the first is saving would add the same app twice.
  const [adding, setAdding] = useState<Record<string, boolean>>({});

  const detect = async () => {
    setDetecting(true);
    setFailed(false);
    try { setHits(await window.claude.models.detectEndpoints() as DetectedEndpoint[]); }
    catch (e) {
      console.warn('[local-apps] search failed:', e);
      // Rows already found stay; a "none found" line beside the failure would contradict it.
      setHits((prev) => (prev?.length ? prev : null));
      setFailed(true);
    }
    finally { setDetecting(false); }
  };
  // Looked for as the page opens: a running app should not need finding by hand.
  useEffect(() => { void detect(); }, []);

  const addEndpoint = async (hit: DetectedEndpoint) => {
    setAddError((prev) => { const n = { ...prev }; delete n[hit.baseUrl]; return n; });
    setAdding((prev) => ({ ...prev, [hit.baseUrl]: true }));
    try {
      await window.claude.providers.upsert({
        type: 'openai-compatible',
        label: hit.label,
        baseUrl: hit.baseUrl,
        enabled: true,
      });
      invalidateProviderTypeCache();
      onAdded?.();
      // Marked at once, so a failed re-check can't empty the list or offer to add it twice. Main's answer then
      // replaces this: a copy kept here would outlive a removal below.
      setHits((prev) => prev && prev.map((h) => h.baseUrl === hit.baseUrl ? { ...h, alreadyAdded: true } : h));
      // benign: the row already says Added
      await window.claude.models.detectEndpoints().then((next) => setHits(next as DetectedEndpoint[]), () => {});
    } catch (e) {
      setAddError((prev) => ({ ...prev, [hit.baseUrl]: plainMessage(e, 'Could not connect to this app.') }));
    } finally {
      setAdding((prev) => ({ ...prev, [hit.baseUrl]: false }));
    }
  };

  return (
    <div className={`${CARD_LEVEL_1} px-3 py-2.5`}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-fg font-medium">Other local apps</p>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => { onCheckAgain?.(); void detect(); }}
          disabled={detecting}
          className="shrink-0"
        >
          {detecting ? 'Looking…' : 'Check again'}
        </Button>
      </div>

      {failed && (
        <ErrorState className="mt-2" variant="inline" message={'Couldn\u2019t look for other model apps.'} onRetry={() => void detect()} />
      )}

      {hits !== null && (
        hits.length === 0 ? (
          <p className="text-2xs text-fg-muted mt-2 px-1">No other local model apps found running.</p>
        ) : (
          <div className="space-y-2 mt-2">
            {hits.map((hit) => {
              const isAdded = hit.alreadyAdded;
              return (
                <div key={hit.baseUrl} className={`${CARD_LEVEL_2} px-3 py-2.5`}>
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="text-xs text-fg">
                        {APP_NAME[hit.kind]} is running on this computer
                        {hit.modelCount != null ? ` (${hit.modelCount} ${hit.modelCount === 1 ? 'model' : 'models'})` : ''}
                      </p>
                      {isAdded && (
                        <p className="text-3xs text-fg-muted mt-0.5">Connected — manage it below.</p>
                      )}
                      {addError[hit.baseUrl] && (
                        <FieldError as="p" className="mt-0.5">{addError[hit.baseUrl]}</FieldError>
                      )}
                    </div>
                    {!isAdded && (
                      <Button size="sm" onClick={() => void addEndpoint(hit)} disabled={adding[hit.baseUrl]} className="shrink-0">
                        Connect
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
