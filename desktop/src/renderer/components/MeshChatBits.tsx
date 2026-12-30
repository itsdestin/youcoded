// The pieces of the Resume list that belong to the Mesh ("Chats on every device"): the device chip on a row, the line a chat shows while it is still arriving, and the
// one popup for a chat whose device is off. Each is the app's own shared part; the only new drawing is the monitor glyph, which is the one Remote access already uses,
// at the project chip's size and weight so the two chips read as a pair.
//
// Every decision here is an answered deck step (owner decks chats / chats-2 / chats-3, in docs/active/design/2026-11-07-mesh-sync/):
//   - the model leaves the row; a monitor and the device name take its place (chats C-1, C-4 "same monitor icon + device name, with (offline) next to it");
//   - nothing on the row for versions, arriving or "two versions" (chats C-1, chats-3 V-1 "need to come back to versions/forking": see MESH-VERSIONS-SEAM in ResumeBrowser);
//   - a chat still arriving: spinner, bar and "12.4 / 30.1 MB" on ONE line in the opened card, where Resume normally is (chats-3 D-1 a);
//   - a chat whose device is off: the normal Resume button, then ONE popup with Continue here / Cancel (chats-3 O-1: "this should just be a normal resume session button, then offer a popup");
//   - a chat only on a device that is off: the same pattern, one button OK (chats-3 D-2, awaiting the owner's confirmation).
import { phoneCannotRun } from '../../shared/mesh-chat-kind';
import { deviceNoun } from '../platform';
import { Button, Dialog, FieldError, OneJobCard, OneJobText, ProgressBar } from './ui';
import BrailleSpinner from './BrailleSpinner';
import { StatusStrip } from './ui/StatusStrip';
import { MonitorIcon } from './mesh/MonitorIcon';
import { COPY } from '../../shared/chatsearch-refs';
import { deviceLabel, failureWords, stuckWords, watchWords } from './mesh/mesh-words';
import { useEscClose } from '../hooks/use-esc-close';
import { MB } from '../../shared/format-bytes';
import type { MeshChatFact, MeshFailure } from '../../shared/mesh-devices-types';
import { reachNow, useReach } from './mesh/reach';

/** What the chip says. WHY one shared rule (mesh-words `deviceLabel`): the status-bar chip and this row must name this device and the others the same way. */
const rowLabel = (f: MeshChatFact, known: boolean): string => deviceLabel({ name: f.deviceName, isThis: f.isThisDevice, offline: !f.deviceOnline && known });

export function DeviceChip({ fact }: { fact: MeshChatFact }) {
  const known = useReach() === 'known';
  const label = rowLabel(fact, known);
  // WHY two spans: on a narrow row the NAME shortens and "(offline)" never does, like "(Not Available)" beside it (ProjectName)
  const off = !fact.isThisDevice && !fact.deviceOnline && known && label.startsWith(fact.deviceName);
  const name = off ? fact.deviceName : label;
  return (
    // WHY a grid: the row may squeeze the name down to the track's floor, and the icon and "(offline)" are never cut
    <span className="grid items-center" /* WHY inline: a ch width has no scale token */ style={{ gridTemplateColumns: `max-content ${name.length <= 5 ? 'max-content' : 'minmax(5ch, max-content)'} max-content` }}>
      <span className="mr-1 flex"><MonitorIcon /></span>
      <span className="truncate">{name}</span>
      {off && <span className="whitespace-pre">{label.slice(fact.deviceName.length)}</span>}
    </span>
  );
}

const mb = (n: number) => (n / MB).toFixed(1);

/** "12.4 / 30.1 MB"; just the held part when the total cannot be told yet. */
const downloadNumbers = (f: MeshChatFact): string =>
  f.bytesTotal !== null ? `${mb(f.bytesHere)} / ${mb(f.bytesTotal)} MB` : `${mb(f.bytesHere)} MB`;

/** A chat still arriving (chats-3 D-1 a, his literal ask: "a standard youcoded loading bar with our spinner and the mb/mb in line with the bar"): the shared spinner, the shared bar (outlined so the empty part shows where "complete" is) and the numbers, on one line. */
export function DownloadLine({ fact }: { fact: MeshChatFact }) {
  const pct = fact.bytesTotal ? (fact.bytesHere / fact.bytesTotal) * 100 : 0;
  return (
    <div className="flex items-center gap-2 py-1.5" onClick={(e) => e.stopPropagation()}>
      <BrailleSpinner size="sm" />
      <ProgressBar percent={pct} outlined aria-label="Copying this chat to this device" className="flex-1 min-w-0" />
      <span className="text-xs text-fg-muted tabular-nums shrink-0" data-mesh-download-numbers>{downloadNumbers(fact)}</span>
    </div>
  );
}

/** Which way Resume goes for a row. `normal` = today's path (no Mesh facts, or the chat runs here). */
export type MeshResumeRoute = 'normal' | 'watch' | 'offline' | 'away';
export function resumeRoute(f: MeshChatFact | undefined): MeshResumeRoute {
  if (f?.updateNeeded) return 'offline';   // the popup says to update; nothing is opened or continued
  if (!f || (f.isThisDevice && !f.needsContinue)) return 'normal';
  if (f.contents === 'away') return 'away';
  // WHY before 'watch': such a chat cannot simply be resumed or watched; the popup with "Continue here" is the way in
  return f.deviceOnline && !f.needsContinue ? 'watch' : 'offline';
}

/** What the preview says where the conversation would be, for a chat that is not all here yet (every other chat is read, from the Mesh when there is no file). */
export const meshPreviewWords = (f: MeshChatFact): string => (f.contents === 'arriving' ? COPY.meshArriving : COPY.meshAway);

/** What the Resume screen does with the answer of `mesh.openChat` for a chat that runs on another device. */
export type MeshOpenStep = 'close-list' | 'offline-popup' | 'checking' | 'failure';
export function meshOpenStep(r: { ok?: boolean; reason?: string } | null | undefined): MeshOpenStep {
  if (r?.ok) return 'close-list';
  if (r?.reason === 'device-offline') return 'offline-popup';
  // WHY its own step: a chat that just moved answers `copy-not-here-yet` until the new device's copy is listed; that is "still checking", said with the existing words, not the generic failure toast
  if (r?.reason === 'copy-not-here-yet') return 'checking';
  return 'failure';
}

/**
 * What went wrong with "Continue here", in words that say only what is known (docs/error-message-standards.md). `away` keeps the device's name from the popup;
 * every other named reason uses the Mesh's own sentence (failureWords), so the strip and this popup never say two things for the same refusal.
 */
function continueFailure(failure: MeshFailure, name: string): string {
  // WHY the approved S-12 sentence (Destin: "why is it being on phone a problem? why can i not open my conversation without the phone?"): it says the chat is stored there and when it will open.
  if (failure.reason === 'chat-unreachable' && reachNow() === 'known') return watchWords.storedOffline(name);
  const w = failureWords(failure);
  return 'message' in w ? w.message : 'Could not continue this chat here. Try again.';
}

/** `ask`: raised from a chat that is open here and takes nothing, so the title is the question itself whatever the reason. */
export type MeshPrompt = { kind: 'offline' | 'away'; fact: MeshChatFact; busy?: boolean; /** pressed, and the chat's messages are still arriving */ waiting?: boolean; /** the hand-over is written: nothing is left to cancel */ tooLate?: boolean; failure?: string; ask?: boolean };

/**
 * The popup for a chat whose device is off. The shared one-job card, the same shape as Switch model and "Remove backup?": the words, buttons stacked full width, the main one on top.
 * WHY two short sentences each: the owner asked for what is different from resuming here, kept short (chats-3 O-1; design 2.7 says what is true: an unfinished reply is dropped and the other device may hold lines this one lacks, shown as a second version).
 * `away` is awaiting the owner's confirmation (chats-3 D-2: he rejected both drawn options and gave no note; this is the same pattern as `offline`, the simplest consistent thing).
 */
export function MeshPromptDialog({ prompt, onContinue, onClose }: { prompt: MeshPrompt | null; onContinue: () => void; onClose: () => void }) {
  // Esc closes only this question, not the Resume list under it (the app's Esc stack: the newest layer first).
  useEscClose(!!prompt, prompt?.tooLate && prompt.busy ? () => {} : onClose);
  const reach = useReach();
  if (!prompt) return null;
  const { fact, busy, failure } = prompt;
  const tooLate = !!busy && !!prompt.tooLate;
  // a chat this device cannot run can only be waited for, like one that is not here
  const away = prompt.kind === 'away' || phoneCannotRun(deviceNoun(), fact.runtime);
  const name = prompt.kind === 'away' ? (fact.heldOn ?? fact.deviceName) : fact.deviceName;
  // Words awaiting the owner's approval: "<name> is offline" would be false for these two.
  const why = away ? undefined : fact.needsContinue;
  if (fact.updateNeeded) {
    return (
      <Dialog open onClose={onClose} layer={3} size="panel" title={watchWords.update} noScreen="the same card as the offline popup, with one sentence">
        <OneJobCard actions={(<>
          <Button variant="primary" onClick={() => { onClose(); window.dispatchEvent(new CustomEvent('youcoded:open-update')); }}>{watchWords.update}</Button>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
        </>)}>
          <OneJobText><p>{watchWords.updateNeeded}</p></OneJobText>
        </OneJobCard>
      </Dialog>
    );
  }
  const runsOn = `This chat runs on ${name}.`;
  const asks = why || (prompt.ask && !away);
  // WHY no "<name> is offline" without knowing: with no network the one true sentence is the title; otherwise the popup's own question, or where the chat runs
  const title = asks ? 'Continue this chat here?' : reach === 'known' ? `${name} is offline` : reach === 'offline' ? watchWords.offlineHere : away ? runsOn : 'Continue this chat here?';
  // (a chat already readable here has nothing to add to the title)
  const awayBody = !(prompt.kind === 'offline' && fact.contents === 'here') && reach === 'known' ? watchWords.storedOffline(name) : null;
  return (
    <Dialog open onClose={onClose} busy={tooLate} layer={3} size="panel" title={title} screen={away ? 'chat/resume/mesh-away' : 'chat/resume/mesh-offline'}>
      <OneJobCard actions={away ? (
        <Button variant="primary" onClick={onClose}>OK</Button>
      ) : (<>
        <Button variant="primary" onClick={onContinue} disabled={busy}>{busy ? 'Continuing…' : 'Continue here'}</Button>
        <Button variant="secondary" onClick={onClose} disabled={tooLate}>Cancel</Button>
      </>)}>
        <OneJobText>
          {/* (in the body, not the title: a title is cut short at a phone's width) */}
          {reach === 'known' && !asks && fact.behindBy ? <p>{watchWords.behindOffline(name!, fact.behindBy)}.</p> : null}
          {away
            ? awayBody && awayBody !== title && <p>{awayBody}</p>
            : why === 'removed' ? <p>The device this chat ran on was removed. Continuing here moves the chat to this device.</p>
            : why === 'unsettled' ? <p>This chat was continued on two devices at once. Continuing here moves it to this device, and anything different on another device stays as a second version.</p>
            : <p>{watchWords.continueOffline(name!)}</p>}
        </OneJobText>
        {prompt.waiting && <StatusStrip tone="busy">{stuckWords.downloading}</StatusStrip>}
        {failure && <FieldError as="p" size="2xs">{failure}</FieldError>}
      </OneJobCard>
    </Dialog>
  );
}

/** The popup after a refused "Continue here". A full server leaves one thing to do, turn the other device on: the popup becomes the one that says so, with OK. */
export function promptAfterFailure(prompt: MeshPrompt, failure: MeshFailure): MeshPrompt {
  // a removed device will never be on
  if (failure.reason === 'server-full' && !prompt.fact.needsContinue) return { kind: 'away', fact: prompt.fact };
  return { ...prompt, busy: false, failure: continueFailure(failure, prompt.fact.deviceName) };
}

export { continueFailure };
