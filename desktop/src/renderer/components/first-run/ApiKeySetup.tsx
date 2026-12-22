import { useState } from 'react';
import { Button, Select, TextInput } from '../ui';
import { StatusStrip } from '../ui/StatusStrip';
import { KEY_SERVICES, KEY_SERVICE_LABEL, recogniseKey, type KeyService } from './recognise-key';

/** "Use an API key" as its own setup page: any supported key, on YouCoded's own assistant. */

const PILL = 'px-6 py-3 rounded-full font-semibold text-base w-full';

export function ApiKeySetup({ onBack, onSubmit }: { onBack: () => void; onSubmit: (key: string, service: KeyService) => void | Promise<void> }) {
  const [checking, setChecking] = useState(false);
  const [apiKey, setApiKey] = useState('');
  // The key prefix names the service; ask only when it cannot.
  const [pickedService, setPickedService] = useState<KeyService>('openai');
  const recognised = recogniseKey(apiKey);
  const unrecognised = !recognised && apiKey.trim().length >= 8;
  const keyService: KeyService | null = recognised ?? (unrecognised ? pickedService : null);
  const submit = async () => {
    if (!keyService || checking) return;
    setChecking(true);
    try { await onSubmit(apiKey, keyService); }
    finally { setChecking(false); }
  };
  const back = () => {
    if (checking) window.claude.firstRun.cancelAuth?.();
    onBack();
  };

  return (
    <div className="w-full flex flex-col items-center gap-4">
      <div className="text-center">
        <p className="text-base font-medium text-fg">Use an API key</p>
        <p className="mt-1 text-sm text-fg-dim leading-relaxed">
          Paste a key from Anthropic, OpenAI, Google or OpenRouter.
        </p>
      </div>

      <TextInput
        type="password"
        size="md"
        aria-label="API key"
        className="w-full"
        placeholder="Paste your API key"
        value={apiKey}
        onChange={(e) => setApiKey(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }}
      />
      {recognised && (
        <p className="text-xs text-fg-dim text-center">{KEY_SERVICE_LABEL[recognised]} key</p>
      )}
      {unrecognised && (
        <div className="w-full flex flex-col gap-1.5">
          <span className="text-xs text-fg-dim">Which service is this key for?</span>
          <Select
            size="md"
            aria-label="Which service is this key for?"
            options={KEY_SERVICES.map((s) => ({ value: s, label: KEY_SERVICE_LABEL[s] }))}
            value={pickedService}
            onChange={(v) => setPickedService(v as KeyService)}
          />
        </div>
      )}

      {checking && <StatusStrip tone="busy" className="w-full">Checking your key…</StatusStrip>}

      <div className="flex flex-col items-stretch gap-3 w-full">
        <Button variant="secondary" onClick={() => void submit()} disabled={!keyService || checking} className={PILL}>
          Verify &amp; Continue
        </Button>
        <Button variant="secondary" onClick={back} className={PILL}>
          Back to sign-in
        </Button>
      </div>
    </div>
  );
}
