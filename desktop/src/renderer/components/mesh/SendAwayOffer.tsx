// The project window for a chat being SENT to a device that lacks its project, or has it unsynced: the same window as TalkOnlyOffer (same cards, same words,
// with the other device's name), except that the copy runs on that device and the caller moves the chat once it is there.
import { useEffect, useState } from 'react';
import { Dialog } from '../ui';
import type { MeshFetchFacts, MeshFetchFailure } from '../../../shared/mesh-devices-types';
import { copyWords as CW, sameProjectWords } from './mesh-words';
import { copyFailure } from './project-copy-failure';
import { SameProjectCard } from './SameProjectCard';
import { CopyConfirmCard, CopyOfferButton, TalkOnlyOffer, hintFor } from './TalkOnlyOffer';

// WHY: the Git sentence says "this computer", and here the missing Git is the other device's
const theirs = (f: MeshFetchFailure): MeshFetchFailure => (f.reason === 'git-missing' ? { reason: 'error' } : f);
type Facts = { kind: 'loading' } | { kind: 'ok'; facts: MeshFetchFacts } | { kind: 'no'; failure: MeshFetchFailure };

export function SendAwayOffer({ chatId, to, name, from, selfName, onWithoutFiles, onCopying, onClose }: {
  chatId: string; to: string; /** the device the chat is going to */ name: string; /** the device the chat is on, as the confirmation names it */ from: string;
  /** this device's own name, so the confirmation says "this device" for it */ selfName?: string;
  onWithoutFiles: () => void; /** the copy started on the other device */ onCopying: (copy: { name: string }) => void; onClose: () => void;
}) {
  const [facts, setFacts] = useState<Facts>({ kind: 'loading' });
  const [step, setStep] = useState<'offer' | 'confirm'>('offer');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MeshFetchFailure | undefined>();
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    let live = true;
    const no = (): void => { if (live) setFacts({ kind: 'no', failure: { reason: 'error' } }); };
    void window.claude.mesh?.fetchProjectFacts?.({ chatId, to }).then((r) => { if (live) setFacts(r.ok ? { kind: 'ok', facts: { ...r.facts, holderName: from } } : { kind: 'no', failure: theirs(r.failure) }); }, no);
    return () => { live = false; };
  }, [chatId, to, from, asked]);

  // the device being sent to answers with everyone who has the project, this device among them by name
  const holders = facts.kind === 'ok' && facts.facts.holderNames?.length
    ? facts.facts.holderNames.map((n) => (n === selfName ? 'this device' : n)).sort((a, b) => Number(b === 'this device') - Number(a === 'this device'))
    : [from.startsWith('this ') ? 'this device' : from];

  const reload = (): void => { setError(undefined); setAsked((n) => n + 1); };
  const copy = async (existing?: 'combine' | 'apart'): Promise<void> => {
    if (facts.kind !== 'ok') return;
    setBusy(true); setError(undefined);
    const r = await window.claude.mesh!.fetchProject!({ chatId, to, ...(existing ? { existing } : {}) }).catch(() => ({ ok: false as const, failure: { reason: 'error' as const } }));
    setBusy(false);
    if (r.ok) onCopying({ name: facts.facts.name }); else setError(theirs(r.failure));
  };

  if (step === 'confirm' && facts.kind === 'ok' && facts.facts.existing) {
    const f = error ? copyFailure(error, name) : null;
    return (
      <Dialog open onClose={onClose} busy={busy} size="panel" title={sameProjectWords.title} screen="chat/project-copy">
        <SameProjectCard name={facts.facts.name} device={from} copying busy={busy} onYes={() => void copy('combine')} onNo={() => void copy('apart')}
          error={f ? (f.message ? { message: f.message, onRetry: reload } : { title: f.title!, explainer: f.explainer!, onRetry: reload }) : undefined} />
      </Dialog>
    );
  }
  if (step === 'confirm' && facts.kind === 'ok') {
    return (
      <Dialog open onClose={onClose} busy={busy} size="panel" title={CW.confirmTitle} screen="chat/project-copy">
        <CopyConfirmCard where={name} holders={holders} facts={facts.facts} busy={busy} waiting={false} error={error} onGo={() => void copy()} onCancel={onClose} onRetry={reload} />
      </Dialog>
    );
  }
  const second = <CopyOfferButton onPress={() => setStep('confirm')} disabled={facts.kind !== 'ok'} hint={facts.kind === 'no' ? hintFor(facts.failure, name) : undefined} />;
  return <TalkOnlyOffer where={name} present={facts.kind === 'ok' && !!facts.facts.existing} noTalk={chatId.startsWith('antigravity:')} open busy={busy} onContinue={onWithoutFiles} onCancel={onClose} secondary={second} />;
}
