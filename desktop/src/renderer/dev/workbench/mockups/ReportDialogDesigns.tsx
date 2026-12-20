// ReportDialogDesigns.tsx — three designs of the marketplace item's Report dialog, and the bottom-of-page hidden-makers
// button, for Destin to pick on a live deck.
//
// WHY (iPhone round walkthrough, 2026-12-13): Destin marked the shipped dialog's lower half "super clunky, we can do
// better than this" (signed out it showed a disabled reason box, "Sign in to send a report", a disabled Report button
// and a Cancel), and asked for the hidden-makers list as "a separate button all the way at the very bottom of the
// marketplace page". Built from the app's own Dialog, SettingRow, Button, Textarea and OverlayPanel so each pane looks
// like the app. Nothing here is sent anywhere; Sign in and Send only move the mockup to its next state.
import React, { useState } from 'react';
import { Button, Dialog, SettingRow, Textarea } from '../../../components/ui';
import { Scrim, OverlayPanel } from '../../../components/overlays/Overlay';

export type ReportDesign = 'choices' | 'quiet-hide' | 'sheet';

const NAME = '42crunch audit';
const MAKER = '42Crunch';

function FlagGlyph() {
  return (
    <svg aria-hidden="true" width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 21V4" /><path d="M5 4h11l-2 4 2 4H5" />
    </svg>
  );
}
function EyeOffGlyph() {
  return (
    <svg aria-hidden="true" width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 3l18 18" /><path d="M10.6 5.1A10 10 0 0 1 12 5c5 0 9 5 9 7a10 10 0 0 1-2.4 3.4M6.1 6.1C4 7.5 3 10.6 3 12c0 2 4 7 9 7a9 9 0 0 0 4.3-1.1" />
    </svg>
  );
}

type Stage = 'start' | 'report' | 'sent' | 'hidden';

function Done({ stage }: { stage: 'sent' | 'hidden' }) {
  return (
    <p role="status" className="py-4 text-sm text-fg-muted text-center">
      {stage === 'sent' ? 'Report sent. The YouCoded team reviews every report.' : `Hidden. ${MAKER}'s items no longer show in the marketplace on this device.`}
    </p>
  );
}

/** The report form, or for a signed-out person one button that signs in. Shared by the three designs. */
function ReportForm({ signedIn, onSignIn, onSent }: { signedIn: boolean; onSignIn(): void; onSent(): void }) {
  const [reason, setReason] = useState('');
  if (!signedIn) {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-xs text-fg-dim">Reports go to the YouCoded team, who review every one. Sign in so they can follow up.</p>
        <Button variant="primary" size="lg" className="w-full" onClick={onSignIn}>Sign in to report</Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-fg-dim">Tell the YouCoded team what is wrong. They review every report.</p>
      <Textarea size="md" className="w-full" rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="What's wrong with it? (optional)" />
      <Button variant="danger" size="lg" className="w-full" onClick={onSent}>Send report</Button>
    </div>
  );
}

/** A: two plain choices first, like a settings list; Report opens its own short page. */
function ChoicesDesign({ signedIn: startSignedIn }: { signedIn: boolean }) {
  const [stage, setStage] = useState<Stage>('start');
  const [signedIn, setSignedIn] = useState(startSignedIn);
  return (
    <Dialog open onClose={() => setStage('start')} title={stage === 'report' ? `Report ${NAME}` : NAME} size="prompt"
      onBack={stage === 'report' ? () => setStage('start') : undefined} noScreen="workbench design mockup">
      {stage === 'sent' || stage === 'hidden' ? <Done stage={stage} /> : stage === 'report' ? (
        <ReportForm signedIn={signedIn} onSignIn={() => setSignedIn(true)} onSent={() => setStage('sent')} />
      ) : (
        <div className="flex flex-col gap-2">
          <SettingRow variant="nav" icon={<FlagGlyph />} title="Report this skill" description="It's harmful, misleading or breaks the rules" onClick={() => setStage('report')} />
          <SettingRow variant="nav" icon={<EyeOffGlyph />} title={`Hide everything from ${MAKER}`} description="Stop seeing their items on this device" onClick={() => setStage('hidden')} />
        </div>
      )}
    </Dialog>
  );
}

/** B: the report is the dialog; hiding the maker is a quiet button under it. No Cancel (the ✕ closes). */
function QuietHideDesign({ signedIn: startSignedIn }: { signedIn: boolean }) {
  const [stage, setStage] = useState<Stage>('start');
  const [signedIn, setSignedIn] = useState(startSignedIn);
  return (
    <Dialog open onClose={() => setStage('start')} title={`Report ${NAME}?`} size="prompt" noScreen="workbench design mockup">
      {stage === 'sent' || stage === 'hidden' ? <Done stage={stage} /> : (
        <div className="flex flex-col gap-4">
          <ReportForm signedIn={signedIn} onSignIn={() => setSignedIn(true)} onSent={() => setStage('sent')} />
          <Button variant="ghost" size="md" className="w-full" onClick={() => setStage('hidden')}>Or hide everything from {MAKER}</Button>
        </div>
      )}
    </Dialog>
  );
}

/** C: a sheet that rises from the bottom of the phone, its choices stacked as big buttons. */
function SheetDesign({ signedIn: startSignedIn }: { signedIn: boolean }) {
  const [stage, setStage] = useState<Stage>('start');
  const [signedIn, setSignedIn] = useState(startSignedIn);
  return (
    <>
      <Scrim layer={2} onClick={() => setStage('start')} />
      <OverlayPanel layer={2} role="dialog" aria-label={`Report ${NAME}`} className="fixed inset-x-2 bottom-2 rounded-2xl p-4 flex flex-col gap-2">
        <p className="text-xs text-fg-dim text-center pb-1">{NAME} · by {MAKER}</p>
        {stage === 'sent' || stage === 'hidden' ? <Done stage={stage} /> : stage === 'report' ? (
          <>
            <ReportForm signedIn={signedIn} onSignIn={() => setSignedIn(true)} onSent={() => setStage('sent')} />
            <Button variant="ghost" size="lg" className="w-full" onClick={() => setStage('start')}>Back</Button>
          </>
        ) : (
          <>
            <Button variant="danger-outline" size="lg" className="w-full" onClick={() => setStage('report')}>Report this skill</Button>
            <Button variant="secondary" size="lg" className="w-full" onClick={() => setStage('hidden')}>Hide everything from {MAKER}</Button>
            <Button variant="ghost" size="lg" className="w-full" onClick={() => setStage('start')}>Cancel</Button>
          </>
        )}
      </OverlayPanel>
    </>
  );
}

export function ReportDialogDesign({ design, signedIn }: { design: ReportDesign; signedIn: boolean }) {
  // A dimmed stand-in for the item page behind, so the pane reads as "over the item's page".
  const page = (
    <div className="p-4 text-fg">
      <h2 className="text-lg font-semibold">{NAME}</h2>
      <p className="text-xs text-fg-dim mt-1">by {MAKER}</p>
    </div>
  );
  return (
    <>
      {page}
      {design === 'choices' && <ChoicesDesign signedIn={signedIn} />}
      {design === 'quiet-hide' && <QuietHideDesign signedIn={signedIn} />}
      {design === 'sheet' && <SheetDesign signedIn={signedIn} />}
    </>
  );
}

/** The bottom of the marketplace's main page, with the hidden-makers button; it opens the list. */
export function HiddenMakersButtonDesign() {
  const [open, setOpen] = useState(false);
  const [hidden, setHidden] = useState<string[]>([MAKER, 'Example Labs']);
  return (
    <div className="p-4 flex flex-col gap-6 text-fg">
      <div className="flex flex-col gap-2 opacity-60">
        <p className="text-sm font-semibold">Editor's Choice</p>
        <div className="h-24 rounded-xl border border-edge-dim" />
      </div>
      {hidden.length > 0 && (
        <div className="flex justify-center pt-2 pb-8">
          <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>Hidden makers ({hidden.length})</Button>
        </div>
      )}
      <Dialog open={open} onClose={() => setOpen(false)} title="Hidden makers" size="prompt" noScreen="workbench design mockup">
        <p className="text-xs text-fg-dim mb-3">Their items don't show in the marketplace on this device.</p>
        <div className="flex flex-col gap-2">
          {hidden.map((m) => (
            <SettingRow key={m} variant="item" title={m}
              control={<Button variant="secondary" size="sm" onClick={() => setHidden((h) => h.filter((x) => x !== m))}>Show again</Button>} />
          ))}
          {hidden.length === 0 && <p className="text-sm text-fg-muted text-center py-2">Nothing hidden.</p>}
        </div>
      </Dialog>
    </div>
  );
}
