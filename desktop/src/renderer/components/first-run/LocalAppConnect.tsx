import { useEffect, useState } from 'react';
import type { DetectedEndpoint } from '../../../shared/model-manager-types';
import { Button, ErrorState, FieldError, LoadingState, SectionLabel, TextInput } from '../ui';
import { StatusStrip } from '../ui/StatusStrip';

/**
 * Point YouCoded at a local model app already running: detected ones (Ollama, LM Studio) or
 * any OpenAI-compatible address.
 */

const PILL = 'px-6 py-3 rounded-full font-semibold text-base w-full';

/** Long enough to see that Check again looked: a local search can answer in a few milliseconds. */
const LOOK_MS = 600;

const APP_NAME: Record<DetectedEndpoint['kind'], string> = { ollama: 'Ollama', lmstudio: 'LM Studio' };

export function LocalAppConnect({ onBack }: { onBack: () => void }) {
  const [hits, setHits] = useState<DetectedEndpoint[] | null>(null);
  const [address, setAddress] = useState('');
  const [addressError, setAddressError] = useState<string | null>(null);
  const [connectingTo, setConnectingTo] = useState<string | null>(null);

  const [looking, setLooking] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);
  const detect = async (atLeastMs = 0) => {
    setLooking(true);
    // Retrying a failed search: "none found" would be a claim nothing has checked.
    if (searchFailed) setHits(null);
    setSearchFailed(false);
    const shown = atLeastMs ? new Promise((r) => setTimeout(r, atLeastMs)) : null;
    try {
      const found = await window.claude.models.detectEndpoints() as DetectedEndpoint[];
      await shown;
      setHits(found);
    } catch (e) {
      console.warn('[first-run] local app search failed:', e);
      await shown;
      setHits([]);
      setSearchFailed(true);
    }
    setLooking(false);
  };
  useEffect(() => { void detect(); }, []);

  // Main checks the app answers; a failure brings the screen back with main's words.
  const connect = async (baseUrl: string, name: string) => {
    setConnectingTo(name);
    setAddressError(null);
    try {
      const result = await window.claude?.firstRun?.connectLocalApp?.(baseUrl, name);
      if (result && result.ok === false) {
        setConnectingTo(null);
        setAddressError(result.message ?? `Couldn’t connect to ${name}.`);
      }
    } catch (e) {
      setConnectingTo(null);
      setAddressError(e instanceof Error ? e.message : `Couldn’t connect to ${name}.`);
    }
  };

  const connectAddress = () => {
    const url = address.trim();
    // Shape check only.
    if (!/^https?:\/\/\S+$/i.test(url)) {
      setAddressError('Enter an address that starts with http://, like http://localhost:8080/v1');
      return;
    }
    void connect(url, url);
  };

  if (connectingTo) {
    return (
      <div className="w-full flex flex-col items-center gap-4">
        <StatusStrip tone="busy" className="w-full" detail="YouCoded opens as soon as it answers.">
          Connecting to {connectingTo}…
        </StatusStrip>
      </div>
    );
  }

  return (
    <div className="w-full flex flex-col items-center gap-4">
      <div className="text-center">
        <p className="text-base font-medium text-fg">Use a model app on this computer</p>
        <p className="mt-1 text-sm text-fg-dim leading-relaxed">
          Already running Ollama, LM Studio or another model app? YouCoded can use it instead of downloading a model.
        </p>
      </div>

      {hits === null ? (
        <LoadingState what="model apps on this computer" verb="Looking for" />
      ) : searchFailed ? (
        <ErrorState variant="inline" message="Couldn’t look for model apps." onRetry={() => void detect(LOOK_MS)} />
      ) : hits.length === 0 ? (
        <p className="text-sm text-fg-dim text-center">No Ollama or LM Studio found running.</p>
      ) : (
        <div className="flex flex-col items-stretch gap-3 w-full">
          <SectionLabel className="text-center">Found on this computer</SectionLabel>
          {hits.map((hit) => (
            <Button key={hit.baseUrl} variant="secondary" className={PILL} onClick={() => void connect(hit.baseUrl, APP_NAME[hit.kind])}>
              Connect to {APP_NAME[hit.kind]}{hit.modelCount != null ? ` · ${hit.modelCount} ${hit.modelCount === 1 ? 'model' : 'models'}` : ''}
            </Button>
          ))}
        </div>
      )}

      <div className="w-full flex flex-col gap-1.5">
        <label htmlFor="first-run-local-app-address" className="text-xs text-fg-dim">
          {hits !== null && hits.length === 0 ? 'Enter the app’s address' : 'Or enter its address'}
        </label>
        <TextInput
          id="first-run-local-app-address"
          size="md"
          className="w-full"
          placeholder="http://localhost:8080/v1"
          value={address}
          onChange={(e) => { setAddress(e.target.value); setAddressError(null); }}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && address.trim()) connectAddress(); }}
        />
        {addressError && <FieldError as="p">{addressError}</FieldError>}
        <p className="text-2xs text-fg-muted">
          Works with any app that offers an OpenAI-compatible address, such as a llama.cpp server.
        </p>
      </div>

      <div className="flex flex-col items-stretch gap-3 w-full">
        <Button variant="secondary" className={PILL} onClick={connectAddress} disabled={!address.trim()}>
          Connect to this address
        </Button>
        {hits !== null && hits.length === 0 && !searchFailed && (
          <Button variant="secondary" className={PILL} onClick={() => void detect(LOOK_MS)} disabled={looking}>
            {looking ? 'Looking…' : 'Check again'}
          </Button>
        )}
        <Button variant="secondary" className={PILL} onClick={onBack}>
          Back
        </Button>
      </div>
    </div>
  );
}
