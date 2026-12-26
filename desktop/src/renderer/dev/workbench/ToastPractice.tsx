// Phone notices (`shoot dev/toast#…`), raised through the app's own announce() so the real toast draws
// them. They fire only after a failure, so no click reaches them. Words come from the real exports.
// Photo-only build (index.tsx).
import { useEffect, useState } from 'react';
import { announce, announceFailed } from '../../utils/announce';
import { LOST_SEND_NOTICE } from '../../state/submit-outgoing';
import { savedPasswordRefusedNotice } from '../../saved-computer-notices';
import { announcePluginTurnedOff } from '../../utils/plugin-off-notice';
import { announceDamagedFile } from '../../utils/settings-repair-notice';
import { announceSessionLost } from '../../utils/session-lost-notice';
import { useScreenOpen, ScreenMark } from '../../shoot-mode';
import { NOTICE_CATALOGUE } from './notice-catalogue';
import { showChatNotice, type ChatNotice } from '../../state/chat-notice-store';
import { pendingInteractionRefusalCopy } from '../../state/pty-input-gate';
import { commandNotInNativeChat, modelSwitchFailed, MODE_UNCHANGED, SKILL_CANT_START, STOP_OFFLINE } from '../../utils/notice-words';

// The per-chat strip above the message box, one kind each (`?strip=<which>`).
const noop = () => {};
const STRIPS: Record<string, ChatNotice> = {
  // Held back: stays until the question is answered or you send.
  held: { key: 'held', tone: 'warn', leave: 'resolved', text: pendingInteractionRefusalCopy(),
    actions: [{ label: 'Send anyway', onClick: noop }, { label: 'Show card', onClick: noop, primary: true }] },
  // Can't be done now: leaves on your next action.
  cant: { key: 'cant', tone: 'warn', leave: 'next-action', text: "Can't compact while your assistant is still working. Stop the current turn, or wait for it to finish." },
  // Failed before anything was sent: red dot, Try again.
  failed: { key: 'failed', tone: 'error', leave: 'next-action', text: "Couldn't run /review: two installed skills have that name (a:review, b:review).",
    actions: [{ label: 'Try again', onClick: noop, primary: true }] },
};

// The most-seen one-line notices. Words that live inline in App.tsx are copied here and must be kept in step;
// the toast itself is the app's own <Toast>.
const NOTICES: Record<string, string> = {
  'resume-failed': "Couldn't resume this conversation.",
  'model-switch-failed': modelSwitchFailed('Opus'),
  'handoff-unavailable': 'Live handoff is available from a computer or a remote connection to one.',
  'slash-unavailable': commandNotInNativeChat('/compact'),
  'skill-unavailable': SKILL_CANT_START,
  'stop-offline': STOP_OFFLINE,
  'mode-unconfirmed': MODE_UNCHANGED,
  'download-failed': 'Couldn’t download Q3 sales.xlsx: the file is no longer on your computer.',
  'open-first': 'Open a conversation first, then try again.',
};

// WHY two call shapes (what-changed run 3, 2026-12-08): the before/after picture tool runs THIS page inside a copy of
// the last release, whose announce() still took the time as a bare number (three parameters). Handed today's options
// object it read the time as nothing, the notice vanished at once, and seven old notices read as "changed".
const hold = (text: string) => {
  if (announce.length >= 3) (announce as unknown as (m: string, ms: number) => void)(text, 60_000);
  else announce(text, { durationMs: 60_000 });
};

export default function ToastPractice() {
  const [shown, setShown] = useState(false);
  // `?dot=1`: a failure for a chat nobody is looking at marks it in the session list. Raised late so App
  // has said which chat is showing; the chat on screen draws no dot.
  useEffect(() => {
    if (new URLSearchParams(location.search).get('dot') !== '1') return undefined;
    const id = setTimeout(() => showChatNotice('wb-2', { key: 'failed', tone: 'error', leave: 'next-action', text: "Couldn't run /review: two installed skills have that name." }), 600);
    return () => clearTimeout(id);
  }, []);
  useScreenOpen('dev/toast', () => {
    const which = new URLSearchParams(location.search).get('toast');
    // Any catalogue notice by id (`?toast=n:<id>`). `?toast=stack`: the quick one sits above, the first
    // needs-you one shows with "1 more".
    if (which === 'stack') {
      const bytes = (id: string) => NOTICE_CATALOGUE.find((n) => n.id === id)!;
      announce(bytes('plugin-turned-off').text, { action: { label: 'Show', onClick: () => {} }, untilClosed: true });
      announce(bytes('settings-repaired').text, { action: { label: 'Show file', onClick: () => {} }, untilClosed: true });
      announce('Copied path', { durationMs: 60_000 });
      setShown(true); return;
    }
    const strip = new URLSearchParams(location.search).get('strip');
    if (strip && STRIPS[strip]) { showChatNotice('wb-1', STRIPS[strip]); setShown(true); return; }
    // Needs you, app-wide: stays until closed (`?toast=k7:<id>`).
    const heads = which?.startsWith('k7:') ? NOTICE_CATALOGUE.find((n) => n.id === which.slice(3)) : undefined;
    if (heads) { announce(heads.text, { action: heads.button ? { label: heads.button, onClick: () => {} } : undefined, untilClosed: true }); setShown(true); return; }
    const listed = which?.startsWith('n:') ? NOTICE_CATALOGUE.find((n) => n.id === which.slice(2)) : undefined;
    // A strip notice is raised in chat `wb-1`, as the real code does; others go through announce().
    if (listed?.strip) {
      showChatNotice('wb-1', {
        key: listed.id, text: listed.text, tone: listed.strip.tone, leave: listed.strip.leave,
        actions: listed.strip.buttons.map((label, i, all) => ({ label, onClick: noop, primary: i === all.length - 1 })),
      });
    } else if (listed?.untilClosed) announce(listed.text, { action: listed.button ? { label: listed.button, onClick: () => {} } : undefined, untilClosed: true });
    else if (listed) announce(listed.text, { durationMs: 60_000, action: listed.button ? { label: listed.button, onClick: () => {} } : undefined });
    else if (which === 'turned-off') announcePluginTurnedOff(60_000);
    else if (which === 'none') { /* the same screen with no notice */ }
    else if (which === 'settings-repaired') announceDamagedFile({ backupPath: '/home/me/.claude/settings.json.corrupt-2026-11-12T04-30-00-000Z' });
    else if (which === 'folders-reset') announceDamagedFile({ file: 'youcoded-folders.json', copyPath: '/home/me/.claude/youcoded-folders.json.damaged-1' });
    else if (which === 'action-failed') announceFailed('copy the path');
    else if (which === 'signed-out') announceSessionLost(() => {}, 60_000);
    // `hold` also works on an older release's announce(), which the before/after picture tool runs this page against.
    else hold(which === 'password' ? savedPasswordRefusedNotice('Home PC') : (which && NOTICES[which]) || LOST_SEND_NOTICE);
    setShown(true);
  });
  useEffect(() => {
    if (!shown) return undefined;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setShown(false); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [shown]);
  if (!shown) return null;
  // A see-through corner square stands for the screen's mark (App draws the toast and has none to give).
  return (
    <div className="fixed left-0 top-0" style={{ width: 12, height: 12, zIndex: 100000 }} role="dialog" aria-label="Notice practice">
      <ScreenMark name="dev/toast" />
    </div>
  );
}
