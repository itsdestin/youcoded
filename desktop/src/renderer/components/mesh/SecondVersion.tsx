// The second version of a chat, on its Resume card (mesh deck rounds 4 and 5): a split-arrow button beside tag and complete, a small popup, and a read-only view.
// WHY the button only exists when the engine reports a second version (`fact.secondVersion`): no field, no button. The engine does not send it yet, and it must
// not before the reader can open "which copy": the reader would otherwise show the main copy under the words "outdated copy".
import { useState } from 'react';
import { Button, Dialog, OneJobCard, OneJobText, Tooltip } from '../ui';
import SessionPreviewPane from '../SessionPreviewPane';
import { useScreenOpen } from '../../shoot-mode';
import type { ChatsearchProvider } from '../../../shared/chatsearch-refs';
import type { MeshChatFact } from '../../../shared/mesh-devices-types';
import { versionWords as V } from './mesh-words';

const day = (ms: number) => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

export function SecondVersion({ second, provider, id, title, name }: { second: NonNullable<MeshChatFact['secondVersion']>; provider: ChatsearchProvider; id: string; title: string; name: string }) {
  const [step, setStep] = useState<null | 'ask' | 'read'>(null);
  const close = () => setStep(null);
  // photo-only build: `shoot` opens the popup and the view by name (the one card that has a second version registers them)
  useScreenOpen('chat/resume/second-version', () => setStep('ask'));
  useScreenOpen('chat/resume/second-version-read', () => setStep('read'));
  return (
    // WHY clicks stop here: the popups are React children of the card, and a click inside them would otherwise also reach the card underneath
    <span className="contents" onClick={(e) => e.stopPropagation()}>
      <Tooltip text={V.title}>
        <button type="button" aria-label={`${V.title} of ${name}`} aria-haspopup="dialog" onClick={() => setStep('ask')} className="px-1 py-1.5 rounded-sm text-fg-2 hover:bg-well">
          <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M12 21v-7M12 14L5 7M12 14l7-7M5 12V7h5M19 12V7h-5" />
          </svg>
        </button>
      </Tooltip>
      {step === 'ask' && (
        <Dialog open onClose={close} size="prompt" title={V.title} screen="chat/resume/second-version">
          <OneJobCard actions={<Button onClick={() => setStep('read')}>{V.read}</Button>}><OneJobText><p>{V.popup}</p></OneJobText></OneJobCard>
        </Dialog>
      )}
      {step === 'read' && (
        <Dialog open onClose={close} title={V.title} subtitle={V.subtitle(second.deviceName, second.updatedMs === undefined ? undefined : day(second.updatedMs))} screen="chat/resume/second-version-read">
          <div className="relative h-[55vh] flex flex-col"><SessionPreviewPane provider={provider} id={id} title={title} version={second.version} /></div>
        </Dialog>
      )}
    </span>
  );
}
