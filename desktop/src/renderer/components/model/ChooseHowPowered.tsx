// Nothing can answer yet: the one notice that says so, in the model list and on the new-chat form.
import { getCapabilities } from '../../platform';
import { Button } from '../ui';

/** Opens Assistant settings on Cloud providers, or on Local models. */
export function openModelSettings(page?: 'local'): void {
  window.dispatchEvent(new CustomEvent('youcoded:open-model-providers', { detail: { page } }));
}

export function ChooseHowPowered({ onChoose }: { onChoose: (page?: 'local') => void }) {
  return (
    <div className="px-4 py-4 text-center space-y-2.5">
      <p className="text-xs text-fg leading-relaxed">Choose how answers are powered</p>
      <p className="text-2xs text-fg-muted leading-relaxed">A plan you already pay for, pay as you go, or free on your computer.</p>
      <div className="flex flex-wrap justify-center gap-2">
        <Button variant="primary" size="sm" onClick={() => onChoose()}>Choose</Button>
        {/* Cloud providers holds no free choice. Local models exists only on the computer itself. */}
        {getCapabilities().nativeWindows && (
          <Button variant="secondary" size="sm" onClick={() => onChoose('local')}>Free, on this computer</Button>
        )}
      </div>
    </div>
  );
}
