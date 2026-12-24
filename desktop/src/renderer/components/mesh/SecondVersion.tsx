// The other versions of a chat, on its Resume card: a split-arrow button beside tag and complete, a small popup, and a read-only view.
// One button however many versions there are, so the card's row of buttons does not grow.
// WHY nothing here without `fact.secondVersions`: the engine must not send it before the reader can open "which copy", or the reader would
// show the main copy under the words "outdated copy". Resume and delete each appear only when the host has that method.
import { kindOfChatId, phoneCannotRun } from '../../../shared/mesh-chat-kind';
import { deviceNoun } from '../../platform';
import { useState } from 'react';
import { Button, Dialog, OneJobCard, OneJobText, Tooltip } from '../ui';
import SessionPreviewPane from '../SessionPreviewPane';
import { BugReportPopup } from '../development/BugReportPopup';
import { useScreenOpen } from '../../shoot-mode';
import type { ChatsearchProvider } from '../../../shared/chatsearch-refs';
import type { MeshAck, MeshFailure, MeshSecondVersion } from '../../../shared/mesh-devices-types';
import { FailureNotice } from './DevicesViews';
import { resumeVersionAsking, type ModelPick } from './model-ask';
import { resumeModelArg } from '../../../shared/model-ids';
import { versionWords as V } from './mesh-words';

const day = (ms: number) => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const dayOf = (v: MeshSecondVersion) => (v.updatedMs === undefined ? undefined : day(v.updatedMs));
const labelOf = (v: MeshSecondVersion) => [v.deviceName, dayOf(v)].filter(Boolean).join(' · ') || V.title;

interface Props { versions: MeshSecondVersion[]; chatId: string; provider: ChatsearchProvider; id: string; title: string; name: string;
  /** What the row's model box holds: used when a version's model is missing here, instead of asking. */
  boxPick?: () => ModelPick | null }

export function SecondVersion({ versions, chatId, provider, id, title, name, boxPick }: Props) {
  const [open, setOpen] = useState(false);
  const [reading, setReading] = useState<MeshSecondVersion | null>(null);
  const [deleting, setDeleting] = useState<MeshSecondVersion | null>(null);
  // resumed or deleted here: gone at once, before the list is read again
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<MeshFailure | null>(null);
  const [report, setReport] = useState(false);
  const left = versions.filter((v) => !gone.has(v.version));
  const close = () => { setOpen(false); setReading(null); setDeleting(null); setFailure(null); };
  // photo-only build: `shoot` opens each window by name (the one card that has another version registers them)
  useScreenOpen('chat/resume/second-version', () => setOpen(true));
  useScreenOpen('chat/resume/second-version-read', () => { setOpen(true); setReading(versions[0]); });
  useScreenOpen('chat/resume/second-version-delete', () => { setOpen(true); setDeleting(versions[0]); });

  const bridge = window.claude?.mesh;
  const act = async (v: MeshSecondVersion, call: (chat: string, version: string) => Promise<MeshAck>) => {
    setBusy(true); setFailure(null);
    try {
      const r = await call(chatId, v.version);
      // the model window was closed: nothing happened
      if (!r.ok && r.failure?.reason === 'cancelled') return;
      if (!r.ok) { setFailure(r.failure ?? { reason: 'error' }); setDeleting(null); return; }
      setGone((g) => new Set(g).add(v.version));
      setReading(null); setDeleting(null);
      if (left.length <= 1) setOpen(false);
    } catch { setFailure({ reason: 'error' }); setDeleting(null); } finally { setBusy(false); }
  };
  // the new chat opens like any resumed chat
  const resumeAndOpen = async (chat: string, version: string): Promise<MeshAck> => {
    const r = await resumeVersionAsking(chat, version, boxPick?.());
    if (!r.ok) return r;
    if (r.resume) window.dispatchEvent(new CustomEvent('youcoded:resume-here', { detail: { claudeSessionId: r.sessionId, projectSlug: r.resume.projectSlug, projectPath: r.resume.projectPath, provider: r.resume.provider, model: r.resume.provider === 'claude' ? resumeModelArg(r.resume.model) : undefined, binding: r.resume.binding } }));
    return { ok: true };
  };
  const resume = bridge?.resumeSecondVersion && !phoneCannotRun(deviceNoun(), kindOfChatId(chatId)) ? (v: MeshSecondVersion) => void act(v, resumeAndOpen) : null;
  const ask = bridge?.deleteSecondVersion ? (v: MeshSecondVersion) => { setFailure(null); setDeleting(v); } : null;
  const failed = failure && <FailureNotice failure={failure} onReport={() => setReport(true)} />;

  if (left.length === 0) return null;
  const buttons = (v: MeshSecondVersion, size: 'sm' | 'md') => (
    <>
      <Button size={size} onClick={() => setReading(v)}>{V.read}</Button>
      {resume && <Button size={size} variant="secondary" disabled={busy} onClick={() => resume(v)}>{V.resume}</Button>}
      {ask && <Button size={size} variant="danger-outline" disabled={busy} onClick={() => ask(v)}>{V.remove}</Button>}
    </>
  );
  return (
    // WHY clicks stop here: the popups are React children of the card, and a click inside them would otherwise also reach the card underneath
    <span className="contents" onClick={(e) => e.stopPropagation()}>
      <Tooltip text={V.title}>
        <button type="button" aria-label={`${V.title} of ${name}`} aria-haspopup="dialog" onClick={() => setOpen(true)} className="px-1 py-1.5 rounded-sm flex items-center gap-0.5 text-fg-2 hover:bg-well">
          <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M12 21v-7M12 14L5 7M12 14l7-7M5 12V7h5M19 12V7h-5" />
          </svg>
          {left.length > 1 && <span className="text-2xs leading-none">{left.length}</span>}
        </button>
      </Tooltip>
      {open && !reading && (
        <Dialog open onClose={close} size="prompt" title={left.length > 1 ? V.titleSeveral : V.title} screen="chat/resume/second-version">
          {left.length === 1 ? (
            <OneJobCard actions={buttons(left[0], 'md')}><OneJobText><p>{V.popup}</p></OneJobText></OneJobCard>
          ) : (
            <div className="space-y-3">
              <OneJobText><p>{V.popupSeveral}</p></OneJobText>
              {left.map((v) => (
                <div key={v.version} role="group" aria-label={labelOf(v)} className="rounded-lg border border-edge p-2 space-y-2">
                  <div className="text-xs text-fg">{labelOf(v)}</div>
                  <div className="flex flex-wrap gap-1.5">{buttons(v, 'sm')}</div>
                </div>
              ))}
            </div>
          )}
          {failed}
        </Dialog>
      )}
      {open && reading && (
        <Dialog open onClose={close} title={V.title} subtitle={V.subtitle(reading.deviceName, dayOf(reading))} screen="chat/resume/second-version-read"
          {...(left.length > 1 ? { onBack: () => { setReading(null); setFailure(null); } } : {})}
          {...(resume || ask ? { footer: (
            <div className="flex justify-end gap-2">
              {ask && <Button variant="danger-outline" disabled={busy} onClick={() => ask(reading)}>{V.remove}</Button>}
              {resume && <Button disabled={busy} onClick={() => resume(reading)}>{V.resume}</Button>}
            </div>
          ) } : {})}>
          {failed}
          <div className="relative h-[55vh] flex flex-col"><SessionPreviewPane provider={provider} id={id} title={title} version={reading.version} /></div>
        </Dialog>
      )}
      {/* Deleting is permanent, so it asks first: the app's destructive confirm, which Enter never presses. */}
      {deleting && bridge?.deleteSecondVersion && (
        <Dialog open onClose={() => setDeleting(null)} layer={3} destructive size="prompt" title={V.confirmTitle} screen="chat/resume/second-version-delete">
          <div className="space-y-3">
            <p className="text-xs text-fg-2 leading-relaxed">{V.confirmBody}</p>
            <div className="flex flex-col gap-2">
              <Button variant="danger" className="w-full" disabled={busy} onClick={() => void act(deleting, (c, x) => bridge.deleteSecondVersion!(c, x))}>{V.remove}</Button>
              <Button variant="secondary" className="w-full" onClick={() => setDeleting(null)}>{V.cancel}</Button>
            </div>
          </div>
        </Dialog>
      )}
      <BugReportPopup open={report} onClose={() => setReport(false)} context={{ surface: 'Resume' }} />
    </span>
  );
}
