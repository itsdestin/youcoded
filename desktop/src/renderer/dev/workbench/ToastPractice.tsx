// The two new phone notices (`shoot dev/toast#…`), raised through the app's own announce() so the real toast draws them.
// WHY a file of its own (phone-reliability review deck, 2026-10-22): both fire from deep inside the send and start-up code
// after a failure, so no click reaches them. The words come from the real code's exports, so the picture cannot drift.
// Photo-only build only (index.tsx). Never ships.
import { useEffect, useState } from 'react';
import { announce, announceFailed } from '../../utils/announce';
import { LOST_SEND_NOTICE } from '../../state/submit-outgoing';
import { savedPasswordRefusedNotice } from '../../remote-gate';
import { announcePluginTurnedOff } from '../../utils/plugin-off-notice';
import { announceSettingsRepaired } from '../../utils/settings-repair-notice';
import { announceSessionLost } from '../../utils/session-lost-notice';
import { useScreenOpen, ScreenMark } from '../../shoot-mode';
import { NOTICE_CATALOGUE } from './notice-catalogue';
import { showChatNotice, type ChatNotice } from '../../state/chat-notice-store';
import { pendingInteractionRefusalCopy } from '../../state/pty-input-gate';

// Waiting-notice deck round 4: the per-chat strip above the message box, with each kind's real words (`?strip=<which>`).
const noop = () => {};
const STRIPS: Record<string, ChatNotice> = {
  // K-1 held back: stays until the question is answered or you send.
  held: { key: 'held', tone: 'warn', leave: 'resolved', text: pendingInteractionRefusalCopy(),
    actions: [{ label: 'Send anyway', onClick: noop }, { label: 'Show card', onClick: noop, primary: true }] },
  // K-3 can't be done now: leaves on your next action.
  cant: { key: 'cant', tone: 'warn', leave: 'next-action', text: "Can't compact while your assistant is still working. Stop the current turn, or wait for it to finish." },
  // K-4 failed before anything was sent: red dot, Try again.
  failed: { key: 'failed', tone: 'error', leave: 'next-action', text: "Couldn't run /review: two installed skills have that name (a:review, b:review).",
    actions: [{ label: 'Try again', onClick: noop, primary: true }] },
};

// WHY (coverage batch B): the most-seen of the app's one-line notices. Their words live inline in App.tsx and the
// phone-action code (not exported), so they are copied here; the toast itself is still the app's own <Toast>.
// If a notice's wording changes in the app, this picture shows the old words until this table follows it.
const NOTICES: Record<string, string> = {
  'resume-failed': "Couldn't resume this conversation.",
  'model-switch-failed': "Couldn't switch to Opus",
  'handoff-unavailable': 'Live handoff is available from a computer or a remote connection to one.',
  'slash-unavailable': "/compact isn't available in YouCoded-runtime sessions yet.",
  'skill-unavailable': "That skill can't be started from here in a YouCoded-runtime session yet.",
  'stop-offline': "Not connected — Stop wasn't sent. Press it again once you're back online.",
  'mode-unconfirmed': "The permission mode didn't change. Your computer didn't confirm it.",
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
  // The red dot (`?dot=1`, waiting-notice T2): a failure raised for a chat nobody is looking at (wb-2, while wb-1 is on screen)
  // marks it in the session list. Raised after a short wait so App has already said which chat it is showing; a failure raised
  // for the chat on screen would (correctly) draw no dot.
  useEffect(() => {
    if (new URLSearchParams(location.search).get('dot') !== '1') return undefined;
    const id = setTimeout(() => showChatNotice('wb-2', { key: 'failed', tone: 'error', leave: 'next-action', text: "Couldn't run /review: two installed skills have that name." }), 600);
    return () => clearTimeout(id);
  }, []);
  useScreenOpen('dev/toast', () => {
    const which = new URLSearchParams(location.search).get('toast');
    // Waiting-notice review deck: any notice from the catalogue, by id (`?toast=n:<id>`), held on screen for the picture.
    // Two notices that need you plus a quick one, all at once (`?toast=stack`): the quick one sits above, the first needs-you one
    // shows with "1 more" (waiting-notice T3, review 2 S2).
    if (which === 'stack') {
      const bytes = (id: string) => NOTICE_CATALOGUE.find((n) => n.id === id)!;
      announce(bytes('plugin-turned-off').text, { action: { label: 'Show', onClick: () => {} }, untilClosed: true });
      announce(bytes('settings-repaired').text, { action: { label: 'Show file', onClick: () => {} }, untilClosed: true });
      announce('Copied path', { durationMs: 60_000 });
      setShown(true); return;
    }
    const strip = new URLSearchParams(location.search).get('strip');
    if (strip && STRIPS[strip]) { showChatNotice('wb-1', STRIPS[strip]); setShown(true); return; }
    // K-7 (needs you, app-wide): stays until closed, outlined Dismiss left, its own button filled right (`?toast=k7:<id>`).
    const heads = which?.startsWith('k7:') ? NOTICE_CATALOGUE.find((n) => n.id === which.slice(3)) : undefined;
    if (heads) { announce(heads.text, { action: heads.button ? { label: heads.button, onClick: () => {} } : undefined, untilClosed: true }); setShown(true); return; }
    const listed = which?.startsWith('n:') ? NOTICE_CATALOGUE.find((n) => n.id === which.slice(2)) : undefined;
    // A notice that now lives in the chat's strip is raised there (the practice chat `wb-1`), exactly as the real code raises it;
    // one that stays floating keeps announce(), and one that stays until closed shows with its button.
    if (listed?.strip) {
      showChatNotice('wb-1', {
        key: listed.id, text: listed.text, tone: listed.strip.tone, leave: listed.strip.leave,
        actions: listed.strip.buttons.map((label, i, all) => ({ label, onClick: noop, primary: i === all.length - 1 })),
      });
    } else if (listed?.untilClosed) announce(listed.text, { action: listed.button ? { label: listed.button, onClick: () => {} } : undefined, untilClosed: true });
    else if (listed) announce(listed.text, { durationMs: 60_000, action: listed.button ? { label: listed.button, onClick: () => {} } : undefined });
    else if (which === 'turned-off') announcePluginTurnedOff(60_000);
    else if (which === 'none') { /* the same screen with no notice: the "Before" picture for card #216 */ }
    else if (which === 'settings-repaired') announceSettingsRepaired('/home/me/.claude/settings.json.corrupt-2026-11-12T04-30-00-000Z', 60_000); // card #11 a
    else if (which === 'action-failed') announceFailed('copy the path'); // card #134 round 4
    else if (which === 'signed-out') announceSessionLost(() => {}, 60_000); // card #216
    // WHY: every notice either side supports must still open; NOTICES (this branch) covers the one-line toasts, and
    // announce() now takes { durationMs } (master) instead of a bare number.
    else hold(which === 'password' ? savedPasswordRefusedNotice('Home PC') : (which && NOTICES[which]) || LOST_SEND_NOTICE);
    setShown(true);
  });
  // Escape closes the marker like any layer (shoot --check presses it).
  useEffect(() => {
    if (!shown) return undefined;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setShown(false); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [shown]);
  if (!shown) return null;
  // A small see-through square in the corner stands for the mark (the toast itself is drawn by App, which has no mark to give).
  return (
    <div className="fixed left-0 top-0" style={{ width: 12, height: 12, zIndex: 100000 }} role="dialog" aria-label="Notice practice">
      <ScreenMark name="dev/toast" />
    </div>
  );
}
