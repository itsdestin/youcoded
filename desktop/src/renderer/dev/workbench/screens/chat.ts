// The chat window and what opens from it (header, composer, status bar), plus
// the full-screen views reached from the header and the welcome screen.
import type { ScreenEntry } from './types';

const chat = (name: string, ...tags: string[]): ScreenEntry => ({ name, tags: ['chat', ...tags] });

export const CHAT: readonly ScreenEntry[] = [
  chat('chat', 'view'),
  // Card #267: the picked read-aloud design (the outline), drawn in the real chat, photographed part-way through a reading (readAloudDemo).
  { ...chat('chat#read-aloud', 'view'), session: 'wb-1', params: { readAloudDemo: '1' }, newIn: 'after' as const },
  // The other Read aloud states, each against the workbench's fake voice (tts-mock.ts): the first-time card, its download, the phone's own voice, no voice.
  { ...chat('chat#read-aloud-first-time', 'view'), session: 'wb-1', params: { readAloudDemo: 'offer' }, newIn: 'after' as const },
  // 2026-12-22: a message in a language whose voice is not on the computer yet.
  { ...chat('chat#read-aloud-language', 'view'), session: 'wb-1', params: { readAloudDemo: 'language-offer' }, newIn: 'after' as const },
  { ...chat('chat#read-aloud-downloading', 'view'), session: 'wb-1', params: { readAloudDemo: 'downloading' }, newIn: 'after' as const },
  { ...chat('chat#read-aloud-no-voice', 'view'), session: 'wb-1', params: { readAloudDemo: 'none' }, sameAs: { name: 'dev/toast#none', why: 'with no voice anywhere the chip shows only the shared notice box, drawn off-screen at the corner' }, newIn: 'after' as const },
  { ...chat('chat#read-aloud-phone', 'view'), session: 'wb-1', params: { readAloudDemo: '1' }, viewport: { width: 390, height: 844 }, newIn: 'after' as const },
  // Lighter-effects deck (2026-12-12): the "Reduce visual effects" window, and the chat with Reduced effects
  // on (fully solid panels and bubbles), to set beside the plain chat.
  { ...chat('chat/lighter-offer', 'dialog'), session: 'wb-1', params: { lighterOffer: '1' }, newIn: 'after' as const },
  { ...chat('chat#reduced-effects', 'view'), session: 'wb-1', params: { reduced: '1' } },
  // UI-only queue review. Before preserves this branch's existing queue design, not old master.
  ...['idle-before', 'idle-after', 'uncertain-before', 'uncertain-after', 'waiting-after'].map(q => ({
    ...chat(`chat#queue-${q}`, 'view'), session: 'wb-1', params: { queuePreview: q },
    ...(q === 'idle-after' ? { sameAs: { name: 'chat', why: 'Immediate delivery intentionally has no extra chrome.' } } : {}),
  })),
  // Spacing review: two stacked queued cards over the chat, wide and phone.
  { ...chat('chat#queue-stack', 'view'), session: 'wb-1', params: { queuePreview: 'stack' } },
  { ...chat('chat#queue-stack-phone', 'view', 'narrow'), session: 'wb-1', params: { queuePreview: 'stack' }, viewport: { width: 390, height: 844 } },
  // Card #62: a waiting message with files attached shows file-name chips (names only).
  { ...chat('chat#queue-waiting-phone', 'view', 'narrow'), session: 'wb-1', params: { queuePreview: 'waiting-after' }, viewport: { width: 390, height: 844 }, newIn: 'after' as const },
  { ...chat('chat#queue-waiting-long', 'view'), session: 'wb-1', params: { queuePreview: 'waiting-long-after' }, newIn: 'after' as const },
  { ...chat('chat#queue-waiting-long-phone', 'view', 'narrow'), session: 'wb-1', params: { queuePreview: 'waiting-long-after' }, viewport: { width: 390, height: 844 }, newIn: 'after' as const, sameAs: { name: 'chat#queue-waiting-phone', why: 'On a phone the words already truncate at the column edge, so a longer message draws the same row.' } },
  { ...chat('chat#queue-uncertain-phone', 'view', 'narrow'), session: 'wb-1', params: { queuePreview: 'uncertain-after' }, viewport: { width: 390, height: 844 } },
  // Phone connection strips (phone-reliability review deck, 2026-10-22). The Android app, since "Use this phone only" is its button;
  // before master the same state reads the old words and has no button.
  { ...chat('chat#phone-reconnecting', 'view', 'narrow'), session: 'wb-1', viewport: { width: 390, height: 844 }, params: { connection: 'remote', platform: 'android', conversation: 'reconnecting' } },
  { ...chat('chat#phone-slow', 'view', 'narrow'), session: 'wb-1', viewport: { width: 390, height: 844 }, params: { connection: 'remote', slow: '1' }, newIn: 'after' as const },
  // Phone layout (built 2026-12-06, youcoded-dev docs/archive/design/2026-11-04-narrow-screens/): one picture per decided surface.
  // A phone browser on remote access: the pill row with the computer icon first.
  { ...chat('chat#phone-pills-compact', 'view', 'narrow'), session: 'wb-1', viewport: { width: 390, height: 844 }, params: { connection: 'remote' }, newIn: 'after' as const },
  // A narrow computer window gets the phone bar too, beside its own window buttons.
  { ...chat('chat#window-decided', 'view', 'narrow'), session: 'wb-1', viewport: { width: 390, height: 844 }, params: {}, newIn: 'after' as const },
  // The phone app's bar: ☰ and the name as one button, Browser and Session files at top right.
  { ...chat('chat#top-menu', 'view', 'narrow'), session: 'wb-1', viewport: { width: 390, height: 844 }, params: { platform: 'android' }, newIn: 'after' as const, sameAs: { name: 'chat#phone', why: 'since the build the phone bar IS the phone screen; kept under this name for the phone-menu decks' } },
  // Card #182 (deck C-6): the same phone after about 20 s of silence — says the computer may be asleep or off.
  { ...chat('chat#phone-unreachable', 'view', 'narrow'), session: 'wb-1', viewport: { width: 390, height: 844 }, params: { connection: 'remote', slow: '1' }, waitMs: 16_000, newIn: 'after' as const },
  // The other connection bands (connection notices above the message box, 2026-10-22), and one on a computer-width browser.
  { ...chat('chat#phone-catching-up', 'view', 'narrow'), session: 'wb-1', viewport: { width: 390, height: 844 }, params: { connection: 'remote', conversation: 'restoring' } },
  { ...chat('chat#phone-out-of-date', 'view', 'narrow'), session: 'wb-1', viewport: { width: 390, height: 844 }, params: { connection: 'remote', conversation: 'incomplete' } },
  { ...chat('chat#remote-reconnecting-wide', 'view'), session: 'wb-1', params: { connection: 'remote', conversation: 'reconnecting' } },
  // Card #213 (phone retest, 2026-11-02): Claude Code's Trust this folder card next to a permission card, on a phone, for the
  // compact prompt-card review.
  // Claude Code's cross-session messages and workflows (2026-12-04): the held-message card, and a message to another
  // session beside a finished workflow's card. Both are new cards, so 'after' only.
  { ...chat('chat#held-message-cc', 'view'), session: 'wb-1', params: { seed: 'bubbles-held-message-cc' }, newIn: 'after' as const },
  { ...chat('chat#messages-workflow-cc', 'view'), session: 'wb-1', params: { seed: 'bubbles-messages-workflow-cc' } },
  { ...chat('chat#messages-workflow-cc-open', 'view'), session: 'wb-1', params: { seed: 'bubbles-messages-workflow-cc' }, open: ['Looked up your other sessions and messaged another session (+1 more)', 'Ran a workflow · release-checks'], newIn: 'after' as const },
  // A running Claude Code workflow (deck cc-workflows-messaging A-4, A-5): its chat card's steps list with Stop, the Workflow chip
  // and its popup, the approval card, and the same on a phone.
  { ...chat('chat#wf-run', 'view'), session: 'wb-1', params: { seed: 'bubbles-workflow-running-cc' }, open: ['Running a sub-agent and running a workflow', 'Running a workflow · release-checks'], newIn: 'after' as const },
  { ...chat('chat/workflow', 'dialog'), session: 'wb-1', params: { seed: 'bubbles-workflow-running-cc' }, newIn: 'after' as const },
  { ...chat('chat#wf-approve', 'view'), session: 'wb-1', params: { seed: 'bubbles-workflow-approve-cc' }, newIn: 'after' as const }, // opens by itself (C-7): a click would fold it
  { ...chat('chat#wf-run-phone', 'view', 'narrow'), session: 'wb-1', viewport: { width: 390, height: 844 }, params: { seed: 'bubbles-workflow-running-cc', platform: 'android' }, open: ['Running a sub-agent and running a workflow', 'Running a workflow · release-checks'], newIn: 'after' as const },
  { ...chat('chat#session-messages-cc', 'view'), session: 'wb-1', params: { seed: 'bubbles-session-messages-cc' }, open: ['Sent 3 messages to other sessions'], newIn: 'after' as const },
  { ...chat('chat#held-message-titled-cc', 'view'), session: 'wb-1', params: { seed: 'bubbles-held-message-titled-cc' }, newIn: 'after' as const },
  { ...chat('chat#trust-phone', 'view', 'narrow'), session: 'wb-1', viewport: { width: 390, height: 844 }, params: { seed: 'bubbles-trust-cc', platform: 'android' } },
  { ...chat('chat#phone', 'view', 'narrow'), session: 'wb-1', viewport: { width: 390, height: 844 }, params: { platform: 'android' } },
  // The Browser's approval card on a phone (card #205): the card the computer publishes, drawn like every other approval card.
  ...['site', 'final', 'handoff'].map((b) => ({ ...chat(`chat#phone-browser-${b}`, 'view', 'narrow'), session: 'wb-1', viewport: { width: 390, height: 844 }, params: { connection: 'remote', platform: 'android', phoneBrowser: b }, newIn: 'after' as const })),
  // Card #134: a picture pasted on a phone attaches to the message box. The practice picture arrives through the Attach button's route,
  // which draws the same chip a pasted one does (the paste itself uploads through that same route).
  { ...chat('chat#phone-pasted-picture', 'view', 'narrow'), session: 'wb-1', viewport: { width: 390, height: 844 }, params: { connection: 'remote', pastedPicture: '1' }, open: ['Attach file'], newIn: 'after' as const },
  { ...chat('chat#permission-phone', 'view', 'narrow'), session: 'wb-1', viewport: { width: 390, height: 844 }, params: { seed: 'bubbles-approval-cc', platform: 'android' } },
  // Model switch in the chat (2026-10-22 review): the same conversation as each runtime drew a switch before (a "/model …" bubble on
  // Claude Code, nothing on native) and after (the "Model switched to …" divider). Both sides come from this checkout's fixtures.
  ...(['cc', 'native'] as const).flatMap(rt => (['before-', ''] as const).map(when => ({
    ...chat(`chat#model-switch-${when}${rt}`, 'view'), session: rt === 'cc' ? 'wb-1' : 'wb-2', params: { seed: `bubbles-model-switch-${when}${rt}` },
  }))),
  // Card #267 task 6: the media money card from the `media-ask` fact (seed-chat.ts ?mediaAsk=), light and phone width, and a finished picture,
  // its right-click menu, the "not on this computer" box, and each way making can fail. Approved pictures: media-creation deck, WB-screens.
  ...(['approve', 'edit', 'edit-outside', 'chatgpt-only', 'no-provider', 'limit'] as const).map((k) => ({ ...chat(`chat#media-ask-${k}`, 'view'), session: 'wb-1', params: { mediaAsk: k }, newIn: 'after' as const })),
  { ...chat('chat#media-ask-approve-phone', 'view', 'narrow'), session: 'wb-1', viewport: { width: 390, height: 844 }, params: { mediaAsk: 'approve', platform: 'android' }, newIn: 'after' as const },
  ...(['picture', 'not-here', 'refused', 'credit', 'not-set-up', 'busy', 'unknown', 'maybe-charged', 'stopped'] as const).map((k) => ({ ...chat(`chat#media-${k}`, 'view'), session: 'wb-2', params: { seed: `bubbles-media-${k}` }, newIn: 'after' as const })),
  { ...chat('chat#media-picture-phone', 'view', 'narrow'), session: 'wb-2', viewport: { width: 390, height: 844 }, params: { seed: 'bubbles-media-picture', platform: 'android' }, newIn: 'after' as const },
  // Card #267 task 7: a video being made (with and without progress), the finished small card, and the two ways it can end without a video. Approved picture:
  // design4-media-video-card-making-then-small.
  ...(['making', 'making-quiet', 'done', 'failed', 'unconfirmed'] as const).map((k) => ({ ...chat(`chat#media-video-${k}`, 'view'), session: 'wb-2', params: { seed: `bubbles-media-video-${k}` }, newIn: 'after' as const })),
  ...(['making', 'done'] as const).map((k) => ({ ...chat(`chat#media-video-${k}-phone`, 'view', 'narrow'), session: 'wb-2', viewport: { width: 390, height: 844 }, params: { seed: `bubbles-media-video-${k}`, platform: 'android' }, newIn: 'after' as const })),
  // Card #267 task 8: the sound box (approved pictures design3-media-sound-card-a-two-lines, design5-media-phone-adjusted): paused, playing 12 s in (a stand-in player,
  // ?soundDemo=playing, frozen at 12 s once Play is pressed), a price that is only about, a file that is not here, the ways making a sound can fail, and the phone.
  ...(['here', 'about', 'not-here', 'unknown', 'unsaved', 'maybe-charged'] as const).map((k) => ({ ...chat(`chat#media-sound-${k}`, 'view'), session: 'wb-2', params: { seed: `bubbles-media-sound-${k}` }, newIn: 'after' as const })),
  ...(['approve-sound', 'approve-sound-openrouter', 'no-provider-sound'] as const).map((k) => ({ ...chat(`chat#media-ask-${k}`, 'view'), session: 'wb-1', params: { mediaAsk: k }, newIn: 'after' as const })),
  { ...chat('chat#media-ask-approve-sound-phone', 'view', 'narrow'), session: 'wb-1', viewport: { width: 390, height: 844 }, params: { mediaAsk: 'approve-sound', platform: 'android' }, newIn: 'after' as const },
  { ...chat('chat#media-sound-playing', 'view'), session: 'wb-2', params: { seed: 'bubbles-media-sound-here', soundDemo: 'playing' }, open: ['Play'], newIn: 'after' as const },
  { ...chat('chat#media-sound-phone', 'view', 'narrow'), session: 'wb-2', viewport: { width: 390, height: 844 }, params: { seed: 'bubbles-media-sound-here', platform: 'android' }, newIn: 'after' as const },
  { ...chat('chat#media-sound-phone-playing', 'view', 'narrow'), session: 'wb-2', viewport: { width: 390, height: 844 }, params: { seed: 'bubbles-media-sound-here', platform: 'android', soundDemo: 'playing' }, open: ['Play'], newIn: 'after' as const },
  { ...chat('chat#media-sound-phone-too-large', 'view', 'narrow'), session: 'wb-2', viewport: { width: 390, height: 844 }, params: { seed: 'bubbles-media-sound-too-large', platform: 'android' }, newIn: 'after' as const },
  // Card #267 task 11 (design §11, the phone table): the pictures above ending `-phone` are the ANDROID APP on its own phone backend, which now shows Open (the
  // phone's own viewer) and no View in folder (the Files app cannot see the app's private folder). These three are a phone PAIRED to a computer: the files are on the
  // computer, so neither button is offered (no dead button).
  ...([['picture', 'bubbles-media-picture'], ['sound', 'bubbles-media-sound-here'], ['video-done', 'bubbles-media-video-done']] as const).map(([k, seed]) => ({
    ...chat(`chat#media-${k}-phone-paired`, 'view', 'narrow'), session: 'wb-2', viewport: { width: 390, height: 844 }, params: { seed, platform: 'android', connection: 'remote' }, newIn: 'after' as const,
  })),
  { ...chat('chat/menu/made-picture', 'menu'), session: 'wb-2', params: { seed: 'bubbles-media-picture' }, newIn: 'after' as const },
  // Card #236 (sign-in expiry + no internet, 2026-11-18): Claude Code's "Login expired" reply, the sign-in from the card, and the
  // ChatGPT / OpenRouter / no-internet cards. The "before" of each is the same conversation on master.
  { ...chat('chat#signin-expired-cc', 'view'), session: 'wb-1', params: { seed: 'bubbles-expired-cc', claudeCode: 'expired' } },
  { ...chat('chat#signin-waiting-cc', 'view'), session: 'wb-1', params: { seed: 'bubbles-expired-cc', claudeCode: 'expired', signIn: 'waiting' }, open: ['Sign in'], newIn: 'after' as const },
  // Overnight bug hunt (2026-12-10): Claude Code's login process ended early — the card says so instead of spinning.
  { ...chat('chat#signin-failed-cc', 'view', 'error-state'), session: 'wb-1', params: { seed: 'bubbles-expired-cc', claudeCode: 'expired', signIn: 'failed' }, open: ['Sign in'], waitMs: 4_000, newIn: 'after' as const },
  { ...chat('chat#signin-back-cc', 'view'), session: 'wb-1', params: { seed: 'bubbles-expired-cc', claudeCode: 'expired' }, open: ['Sign in'], waitMs: 5_000, newIn: 'after' as const },
  { ...chat('chat#signin-offline-cc', 'view'), session: 'wb-1', params: { seed: 'bubbles-expired-cc', claudeCode: 'expired', online: '0' }, open: ['Sign in'], newIn: 'after' as const },
  { ...chat('chat#signin-expired-cc-phone', 'view', 'narrow'), session: 'wb-1', viewport: { width: 390, height: 844 }, params: { seed: 'bubbles-expired-cc', claudeCode: 'expired', platform: 'android' } },
  { ...chat('chat#signin-remote-cc', 'view'), session: 'wb-1', params: { seed: 'bubbles-expired-cc', claudeCode: 'expired', connection: 'remote' } },
  { ...chat('chat#signin-expired-chatgpt', 'view'), session: 'wb-2', params: { seed: 'bubbles-chatgpt-expired' } },
  { ...chat('chat#signin-expired-openrouter', 'view'), session: 'wb-2', params: { seed: 'bubbles-openrouter-rejected' } },
  { ...chat('chat#offline-cc', 'view'), session: 'wb-1', params: { seed: 'bubbles-offline-cc', online: '0' } },
  { ...chat('chat#offline-native', 'view'), session: 'wb-2', params: { seed: 'bubbles-offline', online: '0' } },
  // Waiting-notice T4: the red card in the chat after /compact or /clear fails (native chat), wide and phone, with its Details open.
  ...(['compact', 'compact-summary', 'compact-interrupted', 'compact-detail', 'clear', 'clear-detail'] as const).map((k) => ({
    ...chat(`chat#control-failure-${k}`, 'view'), session: 'wb-2', params: { controlFailure: k },
    ...(k.endsWith('detail') ? { open: ['Details'] } : {}), newIn: 'after' as const,
  })),
  { ...chat('chat#control-failure-phone', 'view', 'narrow'), session: 'wb-2', viewport: { width: 390, height: 844 }, params: { controlFailure: 'compact-detail', platform: 'android' }, open: ['Details'], newIn: 'after' as const },
  // Waiting-notice T2/T6: the session list with the red dot on a chat whose failure you have not seen (wb-2).
  { ...chat('chat/sessions#failure-dot', 'menu'), session: 'wb-1', params: { dot: '1' }, waitMs: 2_500, newIn: 'after' as const },
  chat('chat/sessions', 'menu'),
  // The phone app's full-screen menu.
  { ...chat('chat/sessions#menu-tiles', 'menu', 'narrow'), viewport: { width: 390, height: 844 }, params: { platform: 'android' }, newIn: 'after' as const },
  // The phone's tab bar with its drawer raised: Games and the pinned pages (components/header/phone-tabs.ts).
  { ...chat('chat/sessions#menu-drawer', 'menu', 'narrow'), viewport: { width: 390, height: 844 }, params: { platform: 'android' }, open: ['Show games and pinned pages'], newIn: 'after' as const, escapeStepsBack: 'Back or Escape lowers the tab bar\'s drawer first; the menu stays' },
  // The phone menu scrolled down to Previous sessions, so open and past chats' cards are both seen (Destin on N-3,
  // 2026-12-07: a picture of open chats alone "is also a bad review surface").
  { ...chat('chat/sessions#menu-previous', 'menu', 'narrow'), viewport: { width: 390, height: 844 }, params: { platform: 'android' }, open: [{ do: 'scroll', dir: 'down', times: 5 }], newIn: 'after' as const },
  // The phone menu with New session pressed: the form alone, no search or New session button over it.
  { ...chat('chat/sessions#menu-new', 'menu', 'narrow'), viewport: { width: 390, height: 844 }, params: { platform: 'android' }, open: ['+ New session'], newIn: 'after' as const, escapeStepsBack: 'Back on the form returns to the session list (Destin, 2026-12-07: back gestures should step back)' },
  // A past chat opened from the phone menu to read; sending continues it (state/past-chat-reader.ts).
  { ...chat('chat/past-chat', 'view', 'narrow'), viewport: { width: 390, height: 844 }, params: { platform: 'android' }, newIn: 'after' as const },
  chat('chat/switcher', 'menu'),
  // The assistant's own notifications (card #232, NotifyCard.tsx): one line, wrapped on a phone, the red "Needs your answer", and the
  // jump button while the notification is scrolled away.
  { ...chat('chat/sessions#notify', 'menu'), params: { lights: 'notify' }, newIn: 'after' as const },
  { ...chat('chat#notify', 'view'), session: 'wb-2', params: { seed: 'bubbles-notify' }, newIn: 'after' as const },
  { ...chat('chat#notify-phone', 'view', 'narrow'), session: 'wb-2', params: { seed: 'bubbles-notify' }, viewport: { width: 390, height: 844 }, newIn: 'after' as const },
  { ...chat('chat#notify-answer', 'view'), session: 'wb-2', params: { seed: 'bubbles-notify-answer' }, newIn: 'after' as const },
  { ...chat('chat#notify-answer-phone', 'view', 'narrow'), session: 'wb-2', params: { seed: 'bubbles-notify-answer' }, viewport: { width: 390, height: 844 }, newIn: 'after' as const },
  { ...chat('chat#notify-jump', 'view'), session: 'wb-2', params: { seed: 'bubbles-notify-jump' }, newIn: 'after' as const },
  chat('chat/rename-session', 'dialog'),
  chat('chat/close-session', 'dialog'),
  // The close prompt's other faces (backlog row 17, deck close-session-1): a session
  // carrying only a note (wb-5), one with nothing on it (wb-2), and a phone.
  { ...chat('chat/close-session#note', 'dialog'), session: 'wb-5' },
  { ...chat('chat/close-session#bare', 'dialog'), session: 'wb-2' },
  { ...chat('chat/close-session#phone', 'dialog', 'narrow'), viewport: { width: 390, height: 844 } },
  // A tag clicked: its edit box opens inside the Tags card, as in Session details.
  { ...chat('chat/close-session#tag-edit', 'dialog'), open: ['Edit work'] },
  // The note being written in place ("+ Add a note" on a session with none).
  { ...chat('chat/close-session#note-typing', 'dialog'), session: 'wb-2', open: ['+ Add a note', { do: 'type', target: { role: 'textbox', label: 'Note' }, text: 'Pick this up after the release' }] },
  chat('chat/find', 'bar'),
  chat('chat/skills', 'drawer'),
  chat('chat/commands', 'drawer'),
  // Waiting-notice T5: the same "/c" search in a built-in assistant chat (Claude Code-only commands absent) and in a Claude Code chat (all there).
  { ...chat('chat/commands#native', 'drawer'), session: 'wb-2', newIn: 'after' as const, open: [{ do: 'type', text: '/c' }] },
  { ...chat('chat/commands#claude-code', 'drawer'), session: 'wb-1', newIn: 'after' as const, open: [{ do: 'type', text: '/c' }] },
  // Waiting-notice T5: skills that can't start here, greyed with a line (built-in chat), and a skill whose instructions can't be read, marked in any chat.
  { ...chat('chat/skills#native-greyed', 'drawer'), session: 'wb-2', params: { skillStates: '1' }, newIn: 'after' as const },
  { ...chat('chat/skills#unreadable', 'drawer'), session: 'wb-1', params: { skillStates: '1' }, newIn: 'after' as const },
  // Waiting-notice T5: two skills called Review; "/review" typed in a built-in chat asks which one instead of failing.
  { ...chat('chat#which-skill', 'view'), session: 'wb-2', params: { skillStates: '1' }, newIn: 'after' as const, 
    open: [{ do: 'type', target: { role: 'textbox', label: 'Message your assistant...' }, text: '/review' }, { do: 'key', key: 'Escape' }, { do: 'key', key: 'Enter' }] },
  chat('chat/model-picker', 'dialog'),
  // Custom providers (2026-10-20): a search that finds nothing offers "Check for new
  // models"; the first check finds Mercury 3, a failed one says which list it couldn't reach.
  { ...chat('chat/model-picker#no-match', 'dialog'), newIn: 'after', session: 'wb-2', open: [{ do: 'type', target: { role: 'textbox', label: 'Search all models' }, text: 'mercury' }] },
  { ...chat('chat/model-picker#refreshed', 'dialog'), newIn: 'after', session: 'wb-2', waitMs: 1500, open: [{ do: 'type', target: { role: 'textbox', label: 'Search all models' }, text: 'mercury' }, 'Check for new models'] },
  { ...chat('chat/model-picker#refresh-failed', 'dialog', 'error-state'), newIn: 'after', session: 'wb-2', params: { refresh: 'fail' }, open: [{ do: 'type', target: { role: 'textbox', label: 'Search all models' }, text: 'mercury' }, 'Check for new models'] },
  // Built-in chats get the same Effort row (thinking level per chat): a model with five levels that can be
  // switched off (medium chosen), and one that has no Off and lacks Max (greyed).
  { ...chat('chat/model-picker#native-effort', 'dialog'), newIn: 'after', session: 'wb-2', params: { effort: 'medium' } },
  { ...chat('chat/model-picker#native-effort-no-off', 'dialog'), newIn: 'after', session: 'wb-2', params: { effort: 'noOff' } },
  { ...chat('chat/model-picker#native-effort-phone', 'dialog', 'narrow'), newIn: 'after', session: 'wb-2', params: { effort: 'medium' }, viewport: { width: 390, height: 844 } },
  chat('chat/model-picker/fast-mode', 'dialog'),
  chat('chat/model-picker/switch-model', 'dialog'),
  chat('chat/preferences', 'dialog'),
  // Destin N1: the write of a setting fails, so the notice shows beside it and the switch goes back.
  { ...chat('chat/preferences#save-failed', 'dialog', 'error-state'), params: { fail: 'settings.set' }, open: [{ do: 'scroll', dir: 'down', times: 2 }, { do: 'click', target: { role: 'switch', label: 'Show turn duration' } }] },
  chat('chat/resume', 'dialog'),
  // Waiting-notice T3/T6: a failed resume says so inside the list, with Try again; a handoff that is not available says so there too.
  { ...chat('chat/resume#failed', 'dialog'), params: { resumeNotice: 'failed' }, newIn: 'after' as const },
  { ...chat('chat/resume#unavailable', 'dialog'), params: { resumeNotice: 'unavailable' }, newIn: 'after' as const },
  // The screen for moving a chat here, failed, plain and with the take-over sentence (Try again and Continue are its own buttons).
  { ...chat('chat/handoff', 'view'), session: 'wb-1', newIn: 'after' as const },
  { ...chat('chat/handoff#note', 'view'), session: 'wb-1', params: { handoffNote: '1' }, newIn: 'after' as const },
  { ...chat('chat/resume#stress', 'dialog'), scenario: 'stress' },
  chat('chat/open-tasks', 'dialog'),
  chat('chat/tags', 'dialog'),
  // Session details with Mark complete turned on (close-session-3), and its note being written.
  { ...chat('chat/tags#complete', 'dialog'), open: [{ do: 'click', target: { role: 'switch', label: 'Mark complete' } }] },
  // Session details with its note being written (the shared note box, close-session-2).
  { ...chat('chat/tags#note-typing', 'dialog'), open: ['+ Add a note', { do: 'type', target: { role: 'textbox', label: 'Note' }, text: 'Pick this up after the release' }] },
  // A tag's edit box open in place, and the New tag box — the pair to set beside the quick chips
  // editor's edit and add pages (final-review#CH-5/CH-6: "want to see next to tag edit menu").
  { ...chat('chat/tags#tag-edit', 'dialog'), open: ['Edit work'] },
  { ...chat('chat/tags#new-tag', 'dialog'), open: ['+ New tag'] },
  chat('chat/status-bar', 'dialog'),
  chat('chat/status-bar/themes', 'dialog'),
  chat('chat/context', 'dialog'),
  // Claude Code's auto-compact size on the practice Claude Code chat (wb-1), one entry per state, and the divider an automatic compaction leaves.
  ...(['standard', 'other', 'small', 'off', 'fixed'] as const).map((z) => ({ ...chat(`chat/context#auto-${z}`, 'dialog'), session: 'wb-1', params: { autoCompact: z }, newIn: 'after' as const })),
  { ...chat('chat/context#auto-phone', 'dialog', 'narrow'), session: 'wb-1', params: { autoCompact: 'standard' }, viewport: { width: 390, height: 844 }, newIn: 'after' as const },
  { ...chat('chat/context#auto-ask', 'dialog'), session: 'wb-1', params: { autoCompact: 'standard' }, open: [{ do: 'click', target: { role: 'tab', label: '200k' } }], newIn: 'after' as const },
  { ...chat('chat/context#auto-busy', 'dialog'), session: 'wb-1', params: { autoCompact: 'standard', autoFit: 'busy' }, open: [{ do: 'click', target: { role: 'tab', label: '1M' } }], newIn: 'after' as const },
  { ...chat('chat#auto-compacted', 'view'), session: 'wb-1', params: { autoCompact: 'standard' }, newIn: 'after' as const },
  // Card #342: the rebuilt popup on the practice ChatGPT/OpenRouter chat (wb-2), one entry per state.
  ...(['medium', 'standard', 'capped', 'local', 'fixed'] as const).map((z) => ({ ...chat(`chat/context#size-${z}`, 'dialog'), session: 'wb-2', params: { contextSize: z }, newIn: 'after' as const })),
  { ...chat('chat/context#size-count', 'dialog'), session: 'wb-2', params: { contextSize: 'medium' }, open: [{ do: 'click', target: { role: 'tab', label: 'Count' } }], newIn: 'after' as const },
  { ...chat('chat/context#size-ask', 'dialog'), session: 'wb-2', params: { contextSize: 'medium', sizeFit: 'summary' }, open: [{ do: 'click', target: { role: 'tab', label: '250k' } }], newIn: 'after' as const },
  { ...chat('chat/context#size-busy', 'dialog'), session: 'wb-2', params: { contextSize: 'medium', sizeFit: 'busy' }, open: [{ do: 'click', target: { role: 'tab', label: '250k' } }, 'Summarize'], newIn: 'after' as const },
  { ...chat('chat/context#size-phone', 'dialog', 'narrow'), session: 'wb-2', params: { contextSize: 'medium' }, viewport: { width: 390, height: 844 }, newIn: 'after' as const },
  { ...chat('chat/context#about', 'dialog'), session: 'wb-2', params: { contextSize: 'medium' }, open: [{ do: 'click', target: { role: 'button', label: 'What is this?' } }], newIn: 'after' as const },
  // A real, unexpired announcement — statusData otherwise always sends `null`.
  { ...chat('chat/announcement', 'dialog'), params: { announcement: '1' } },
  chat('chat/quick-chips', 'dialog'),
  chat('chat/quick-chips/edit', 'dialog'),
  chat('chat/quick-chips/add', 'dialog'),
  // Remove asks first, in place (as Delete tag does), and Add pressed with both boxes empty says
  // why under each box (as New tag's Create does) — final-review#CH-5/CH-6.
  { ...chat('chat/quick-chips/edit#remove', 'dialog'), open: ['Remove'] },
  { ...chat('chat/quick-chips/add#empty', 'dialog'), open: ['Add'] },
  chat('chat/session-context', 'dialog'),
  // A skill's fold, opened and pointed at — now the shared FoldRow (submit-ticket-5).
  // The three tabs (#251): Global and Project each get a picture, on both engines
  // (wb-2 is the native chat, wb-1 the Claude Code one — whose Global tab is mostly
  // "Claude Code doesn't share this", which is exactly what needs looking at).
  { ...chat('chat/session-context#global', 'dialog'), session: 'wb-2', open: [{ do: 'click', target: { role: 'tab', label: 'Global context' } }], newIn: 'after' },
  // The lower half of Global — the engine's own system instructions, tools and add-ons — which sits below the fold.
  { ...chat('chat/session-context#global-engine', 'dialog'), session: 'wb-2', open: [{ do: 'click', target: { role: 'tab', label: 'Global context' } }, { do: 'scroll', dir: 'down', times: 3 }], newIn: 'after' },
  { ...chat('chat/session-context#project', 'dialog'), session: 'wb-2', open: [{ do: 'click', target: { role: 'tab', label: 'Project context' } }], newIn: 'after' },
  // The plain name above opens the Claude Code chat; this is Overview on YouCoded's own engine.
  { ...chat('chat/session-context#native', 'dialog'), session: 'wb-2' },
  { ...chat('chat/session-context#claude-code-global', 'dialog'), session: 'wb-1', open: [{ do: 'click', target: { role: 'tab', label: 'Global context' } }], newIn: 'after' },
  { ...chat('chat/session-context#skill-open-hover', 'dialog', 'fold'), open: [{ do: 'click', target: { role: 'tab', label: 'Global context' } }, 'theme-builder Build, preview and publish a community theme', { do: 'hover', target: { role: 'button', label: 'theme-builder Build, preview and publish a community theme' } }] },
  { ...chat('chat/session-context#ancestors', 'dialog'), session: 'wb-2', params: { contextChain: '1' } },
  // An Antigravity chat (the third engine): Overview, Global and Project, fed the record main publishes for one (fixtures/agy-session-context.ts).
  { ...chat('chat/session-context#antigravity', 'dialog'), session: 'wb-2', params: { agyChat: 'context' }, newIn: 'after' as const },
  { ...chat('chat/session-context#antigravity-global', 'dialog'), session: 'wb-2', params: { agyChat: 'context' }, open: [{ do: 'click', target: { role: 'tab', label: 'Global context' } }], newIn: 'after' as const },
  { ...chat('chat/session-context#antigravity-global-lower', 'dialog'), session: 'wb-2', params: { agyChat: 'context' }, open: [{ do: 'click', target: { role: 'tab', label: 'Global context' } }, { do: 'scroll', dir: 'down', times: 4 }], newIn: 'after' as const },
  { ...chat('chat/session-context#antigravity-project', 'dialog'), session: 'wb-2', params: { agyChat: 'context' }, open: [{ do: 'click', target: { role: 'tab', label: 'Project context' } }], newIn: 'after' as const },
  chat('chat/quit-sessions', 'dialog'),
  // Restart to update with chats open (#183 Q-busy): the same prompt, in restart words.
  { ...chat('chat/quit-sessions#update', 'dialog'), params: { quitReason: 'update' } },
  // Each first-run warning, once per kind (localStorage is unwritten on a fresh
  // photo-only tab, so every kind is still un-acknowledged).
  ...['skip-permissions', 'full-auto', 'small-model', 'agy-auto', 'antigravity'].map((k) => chat(`chat/first-time-warning/${k}`, 'dialog')),
  // Where YouCoded adds no plugin, the notice does not name one. No computer reaches it while reporter-plugin.ts INSTALL_ON_WINDOWS is on
  // (a too-old Antigravity gets the normal notice); pictured because the switch path is kept.
  { ...chat('chat/first-time-warning/antigravity#no-plugin', 'dialog'), params: { agyPlugin: '0' } },
  chat('chat/files', 'pane'),
  chat('chat/terminal', 'view'),
  // Terminal view on a phone, in each chrome style: the key row above the box and the floating up/down
  // arrows (TerminalToolbar.tsx) only show on a touch screen, so these are the pictures of them.
  ...([['phone', undefined], ['phone-floating', 'floating'], ['phone-float', 'float']] as const).map(([state, chrome]) => ({
    ...chat(`chat/terminal#${state}`, 'view', 'narrow'),
    params: { platform: 'android', ...(chrome ? { chrome } : {}) }, viewport: { width: 390, height: 844 },
  })),
  // Terminal view in a web browser reaching a computer (2026-11-09): a mouse laptop, and a phone's browser.
  { ...chat('chat/terminal#laptop-browser', 'view'), params: { platform: 'desktop', connection: 'remote' } },
  { ...chat('chat/terminal#phone-browser', 'view', 'narrow'), params: { connection: 'remote' }, viewport: { width: 390, height: 844 } },
  chat('chat/games', 'pane'),
  // The Browser (2026-10-13): the panel (opened by name) and the ask card in the chat, per
  // scene of the workbench's fake browser (?browser=, dev/workbench/browser-mock.ts).
  { ...chat('chat/browser', 'pane', 'browser'), params: { browser: 'working' } },
  { ...chat('chat/browser#explainer', 'pane', 'browser'), params: { browser: 'explainer' } },
  { ...chat('chat/browser#starting', 'pane', 'browser'), params: { browser: 'starting' } },
  { ...chat('chat/browser#error', 'pane', 'browser', 'error-state'), params: { browser: 'error' } },
  // WHY (2026-11-02 rework 3): the "extra protection is off" notice had no screen. Closed, and with its Details folded open.
  { ...chat('chat/browser#protection-off', 'pane', 'browser'), params: { browser: 'sandbox' } },
  { ...chat('chat/browser#protection-off-open', 'pane', 'browser'), params: { browser: 'sandbox' }, open: ['Details'], newIn: 'after' },
  { ...chat('chat/browser#narrow', 'pane', 'browser', 'narrow'), params: { browser: 'working' }, viewport: { width: 390, height: 844 } },
  ...['site', 'form', 'final', 'local', 'handoff', 'no-browser', 'downloading'].map((b) => ({ ...chat(`chat#browser-${b}`, 'view', 'browser'), params: { browser: b } })),
  // Right-click menus, opened on the first visible element of each kind.
  chat('chat/menu/assistant', 'menu'),
  chat('chat/menu/user', 'menu'),
  chat('chat/menu/composer', 'menu'),
  chat('chat/menu/code', 'menu'),
  chat('chat/menu/file', 'menu'),
  // Card #143 c: the real strip that asks Replace / Add to end when a quick chip is tapped over typed words.
  chat('chat/chip-choice', 'view'),
  // Card #143 a: right-click on a picture in a chat.
  { ...chat('chat/menu/image', 'menu'), session: 'wb-2', params: { seed: 'bubbles-picture' } },
  // Card #267 task 10: the mic's menu (Speech to text / Attach a recording), a recording in progress (the workbench's fake microphone), the recording as sent, and on a phone.
  { ...chat('chat/voice/menu', 'dialog'), newIn: 'after' as const },
  { ...chat('chat/voice/recording', 'view'), newIn: 'after' as const },
  { ...chat('chat#recording-sent', 'view'), session: 'wb-2', params: { seed: 'bubbles-recording-sent' }, newIn: 'after' as const },
  { ...chat('chat#recording-sent-phone', 'view', 'narrow'), session: 'wb-2', viewport: { width: 390, height: 844 }, params: { seed: 'bubbles-recording-sent', platform: 'android' }, newIn: 'after' as const },
  chat('chat/voice/vocabulary', 'dialog'),
  { ...chat('chat/voice/vocabulary#empty', 'dialog'), params: { vocabulary: 'empty' } },
  { ...chat('chat/voice/vocabulary#stress', 'dialog', 'stress'), scenario: 'stress', params: { vocabulary: 'stress' } },
  { ...chat('chat/voice/vocabulary#narrow', 'dialog', 'narrow'), viewport: { width: 390, height: 844 } },
  // No session at all: the first screen a new user sees.
  { name: 'welcome', tags: ['view'], scenario: 'empty' },
  { name: 'welcome/back', tags: ['dialog'], scenario: 'welcome-back', mark: 'chat/resume',
    escapeStepsBack: 'Recovery requires an explicit Resume or Start fresh choice; Escape must leave the popup open.' },
  // A returning user: past conversations but none open, so Resume session shows beside New session.
  { name: 'welcome#returning', tags: ['view'], scenario: 'returning' },
  { name: 'welcome/new-session', tags: ['view'], scenario: 'empty', sameAs: { name: 'welcome', why: 'a first-ever launch opens the form already' } },
  // The first-ever launch as the phone app draws it: the one start screen phones keep (Destin, 2026-12-09: "the only
  // exception would be the first-ever app launch"). With past chats, a phone opens the newest one instead.
  { name: 'welcome#phone-first', tags: ['view', 'narrow'], scenario: 'empty', viewport: { width: 390, height: 844 }, params: { platform: 'android' } },
  { name: 'projects', tags: ['view', 'projects'] },
  { name: 'marketplace', tags: ['view', 'marketplace'] },
  { name: 'library', tags: ['view', 'marketplace'] },
  // A just-signed-in account with no handle yet (mock-shim's `?handleMissing=1`,
  // paired with `?signedIn=1` so account.user() reports one at all).
  { name: 'handle-prompt', tags: ['dialog'], params: { signedIn: '1', handleMissing: '1' } },
  // Conversations on the practice sessions. wb-2 is the native-runtime session that the
  // seeded conversations, OpenRouter error cards and the stalled replay play into.
  { ...chat('chat#native', 'view'), session: 'wb-2' },
  // WHY: photograph the real admin confirmation and the unchanged push confirmation it reuses.
  { ...chat('chat#push-choices', 'view', 'approval'), session: 'wb-2', params: { seed: 'bubbles-push-approval', latency: '150' }, open: ['Always allow'] },
  // WHY (Ask first, websites): the first-visit question a native chat raises for a new site.
  { ...chat('chat#web-visit', 'view', 'approval'), session: 'wb-2', params: { seed: 'bubbles-web-visit-approval', latency: '150' } },
  // WHY (audit finding 10): the Always-allow choices for a download, an upload and a plain package install.
  ...['curl-download', 'curl-upload', 'npm-install'].map((g) => ({ ...chat(`chat#grant-${g}`, 'view', 'approval'), session: 'wb-2', params: { seed: `bubbles-grant-${g}`, latency: '150' }, open: ['Always allow'] })),
  // WHY (Always-allow review 2026-11-01): the new Always-allow states — a download limited to one website (and the redirect
  // case, which keeps only the word-for-word choice), a joined-up command remembered part by part, and the file-edit card
  // with "Allow for this chat" plus the this-file / this-folder choice.
  { ...chat('chat#grant-curl-redirect', 'view', 'approval'), session: 'wb-2', params: { seed: 'bubbles-grant-curl-redirect', latency: '150' }, open: ['Always allow'] },
  // Round-3 Q-7: a download that follows links can now take the one-website choice; this shows it picked, with its small print.
  { ...chat('chat#grant-curl-redirect-site', 'view', 'approval'), session: 'wb-2', params: { seed: 'bubbles-grant-curl-redirect', latency: '150' }, open: ['Always allow', 'Always allow downloads from example.com only'] },
  ...['chain', 'chain-risky'].map((g) => ({ ...chat(`chat#grant-${g}`, 'view', 'approval'), session: 'wb-2', params: { seed: `bubbles-grant-${g}`, latency: '150' }, open: ['Always allow', 'Each part on its own'] })),
  { ...chat('chat#edit-ask', 'view', 'approval'), session: 'wb-2', params: { seed: 'bubbles-edit-ask', latency: '150' } },
  { ...chat('chat#edit-choices', 'view', 'approval'), session: 'wb-2', params: { seed: 'bubbles-edit-ask', latency: '150' }, open: ['Always allow', 'Files in src/components'] },
  { ...chat('chat#admin-approval', 'view', 'approval'), session: 'wb-2', params: { seed: 'bubbles-admin', latency: '150' } },
  { ...chat('chat#admin-choices', 'view', 'approval'), session: 'wb-2', params: { seed: 'bubbles-admin', latency: '150' }, open: ['Always allow'] },
  { ...chat('chat#admin-choices-phone', 'view', 'approval', 'narrow'), session: 'wb-2', params: { seed: 'bubbles-admin', latency: '150' }, open: ['Always allow'], viewport: { width: 390, height: 844 } },
  // WHY (card #207): the comment tool's outside-the-project ask, on both chat kinds and a phone.
  { ...chat('chat#outside-comments', 'view', 'approval'), session: 'wb-2', params: { seed: 'bubbles-outside-comments', latency: '150' } },
  { ...chat('chat#outside-comments-cc', 'view', 'approval'), session: 'wb-1', params: { seed: 'bubbles-outside-comments-cc', latency: '150' } },
  { ...chat('chat#outside-comments-today-cc', 'view', 'approval'), session: 'wb-1', params: { seed: 'bubbles-outside-comments-today-cc', latency: '150' } },
  // WHY: YouCoded's own tools (comments, Pages) and a refused new file, as a Claude Code chat names them; the same words show in every chat type.
  { ...chat('chat#own-tools-cc', 'view', 'conversation'), session: 'wb-1', params: { seed: 'bubbles-own-tools-cc' } },
  { ...chat('chat#outside-comments-phone', 'view', 'approval', 'narrow'), session: 'wb-2', params: { seed: 'bubbles-outside-comments', latency: '150' }, viewport: { width: 390, height: 844 } },
  // WHY: the same recovered history remains readable at every readiness phase.
  ...['opening', 'connecting', 'failed', 'ready'].flatMap(phase => [
    { ...chat(`chat#native-startup-${phase}`, 'view', 'native-startup', ...(phase === 'failed' ? ['error-state'] : [])),
      session: 'wb-2', params: { nativeStartup: phase }, ...(phase === 'ready' ? {} : { mark: `chat/native-startup-${phase}` }) },
    { ...chat(`chat#native-startup-${phase}-narrow`, 'view', 'native-startup', 'narrow'),
      session: 'wb-2', params: { nativeStartup: phase }, viewport: { width: 390, height: 844 },
      ...(phase === 'ready' ? {} : { mark: `chat/native-startup-${phase}` }) },
  ]),
  // Dev-only fixture: real shared question card with duplicate wording, selected
  // and typed via explore rather than drawing a stand-in or changing the app.
  { ...chat('chat#questions-native', 'view'), session: 'wb-2', params: { seed: 'bubbles-questions-native' } },
  { ...chat('chat#questions-cc', 'view'), session: 'wb-1', params: { seed: 'bubbles-questions-cc' } },
  // Waiting-notice review deck (2026-11-23): the real refusal notice, raised the way a person raises it: a question waits, they type and press Enter.
  { ...chat('chat#blocked-send', 'view'), session: 'wb-1', params: { seed: 'bubbles-questions-cc' }, newIn: 'after' as const,
    open: [{ do: 'type', target: { role: 'textbox', label: 'Message your assistant...' }, text: 'also make the trim match the doors' }, { do: 'key', key: 'Enter' }] },
  { ...chat('chat#chatgpt', 'view'), session: 'wb-3' },
  { ...chat('chat#chatgpt-plan-limit', 'view', 'error-state'), session: 'wb-3', params: { planLimit: '1' } },
  { ...chat('chat#chatgpt-app-limit', 'view', 'error-state'), session: 'wb-3', params: { planLimit: 'official', chatgpt: 'official' } },
  { ...chat('chat#stalled', 'view', 'error-state'), session: 'wb-2', params: { stalled: '1' } },
  ...['key-rejected', 'key-expired', 'credit-short', 'request-refused'].map((e) => ({ ...chat(`chat#openrouter-${e}`, 'view', 'error-state'), session: 'wb-2', params: { openrouter: 'verified', providerError: e } })),
  // The sorted error card (error-card.questions, 2026-10-21): one per kind, on an Anthropic session.
  ...['overloaded', 'spend-limit', 'key-rejected', 'too-long', 'unknown'].map((e) => ({ ...chat(`chat#anthropic-${e}`, 'view', 'error-state'), session: 'wb-2', params: { anthropicError: '1', providerError: `anthropic-${e}` } })),
  { ...chat('chat#step-limit', 'view'), session: 'wb-2', params: { anthropicError: '1', providerError: 'step-limit' } },
  // The other endings that also offer Keep going (recovery piece, 2026-12-18): cut off at the reply limit, thinking used the whole allowance, empty reply.
  ...['cutoff', 'thinking', 'empty'].map((e) => ({ ...chat(`chat#${e}-keep-going`, 'view'), session: 'wb-2', params: { anthropicError: '1', providerError: `${e}-keep-going` } })),
  ...['handoff', 'reasoning-stop', 'skill-first', 'approval', 'skills-spread', 'skills-chain', 'deliverables', 'mix', 'silent-steps'].map((b) => ({ ...chat(`chat#bubbles-${b}`, 'view', 'conversation'), session: 'wb-2', params: { seed: `bubbles-${b}` } })),
  // First-run setup, one entry per step (?firstRun=<STEP>). LAUNCH_WIZARD is left out: it
  // hands over to the app after 1.5 s by design.
  ...['DETECT_PREREQUISITES', 'INSTALL_PREREQUISITES', 'AUTHENTICATE'].map((st) => ({ name: `first-run#${st.toLowerCase().replace(/_/g, '-')}`, tags: ['first-run', 'view'], params: { firstRun: st } })),
  // The sign-in step's second page, one kind opened (deck first-run-2 P2-3).
  // Antigravity beside the other plans, in its settings card's three states.
  // WHY sameAs for not-installed: its row reads "Log in with Google Antigravity" exactly as signed-out does (Destin, 2026-12-19: one
  // name before and after the install, which happens on the press), so the two pictures match on purpose.
  ...['signed-out', 'not-installed', 'signed-in'].map((st) => ({ name: `first-run#signin-plan-antigravity-${st}`, tags: ['first-run', 'view', 'sign-in'], params: { firstRun: 'AUTHENTICATE', signInPick: 'plan', antigravity: st },
    ...(st === 'not-installed' ? { sameAs: { name: 'first-run#signin-plan-antigravity-signed-out', why: 'Missing and signed out show the same "Log in with Google Antigravity" row; the install happens on the press.' } } : {}) })),
  { name: 'first-run#signin-payg', tags: ['first-run', 'view'], params: { firstRun: 'AUTHENTICATE', signInPick: 'payg' } },
  // The sign-in choices in the Android app: the free row shows as "Coming soon" and cannot be opened (2026-11-25).
  // Claude Code downloading on a phone after "Log in with Claude" (the box's first start, about 40 s on an iPhone).
  { name: 'first-run#claude-installing-phone', tags: ['first-run', 'view', 'narrow'], viewport: { width: 390, height: 844 }, params: { firstRun: 'AUTHENTICATE', platform: 'android', authMode: 'oauth', claudeInstall: 'installing' }, newIn: 'after' as const },
  { name: 'first-run#claude-getting-ready-phone', tags: ['first-run', 'view', 'narrow'], viewport: { width: 390, height: 844 }, params: { firstRun: 'AUTHENTICATE', platform: 'android', authMode: 'oauth', claudeInstall: 'installing', claudeStage: 'ready' }, newIn: 'after' as const },
  { name: 'first-run#claude-downloading-phone', tags: ['first-run', 'view', 'narrow'], viewport: { width: 390, height: 844 }, params: { firstRun: 'AUTHENTICATE', platform: 'android', authMode: 'oauth', claudeInstall: 'installing', claudeStage: 'download' }, newIn: 'after' as const },
  { name: 'first-run#claude-tools-phone', tags: ['first-run', 'view', 'narrow'], viewport: { width: 390, height: 844 }, params: { firstRun: 'AUTHENTICATE', platform: 'android', authMode: 'oauth', claudeInstall: 'installing', claudeStage: 'tools' }, newIn: 'after' as const },
  { name: 'first-run#authenticate-phone', tags: ['first-run', 'view', 'narrow'], viewport: { width: 390, height: 844 }, params: { firstRun: 'AUTHENTICATE', platform: 'android' }, newIn: 'after' as const },
  { name: 'first-run#installing', tags: ['first-run', 'view'], params: { firstRun: 'INSTALL_PREREQUISITES', prereqs: 'installing' } },
  { name: 'first-run#install-failed', tags: ['first-run', 'view'], params: { firstRun: 'INSTALL_PREREQUISITES', prereqs: 'failed' } },
  { name: 'first-run#authenticate-chatgpt', tags: ['first-run', 'view', 'sign-in'], params: { firstRun: 'AUTHENTICATE', authMode: 'chatgpt' } },
  { name: 'first-run#authenticate-antigravity', tags: ['first-run', 'view', 'sign-in'], params: { firstRun: 'AUTHENTICATE', authMode: 'antigravity', antigravity: 'signed-out' }, newIn: 'after' as const },
  // Card #236: a sign-in button pressed with no internet — the browser stays closed and the screen says why.
  { name: 'first-run#authenticate-offline', tags: ['first-run', 'view', 'sign-in'], params: { firstRun: 'AUTHENTICATE', signInPick: 'plan', online: '0' }, newIn: 'after' as const },
  // A new user's checklist: Git installing, then Git done at sign-in (?prereqs, mock-shim).
  { name: 'first-run#setup-installing', tags: ['first-run', 'view'], viewport: { width: 800, height: 440 }, params: { firstRun: 'INSTALL_PREREQUISITES', prereqs: 'installing' } },
  { name: 'first-run#setup-done', tags: ['first-run', 'view'], viewport: { width: 800, height: 680 }, params: { firstRun: 'AUTHENTICATE', prereqs: 'done' } },
  // The arcade signed in (a friend online), and its lonelier states.
  { ...chat('chat/games#signed-in', 'pane', 'games'), params: { signedIn: '1' } },
  ...['degraded', 'empty'].map((a) => ({ ...chat(`chat/games#${a}`, 'pane', 'games'), params: { signedIn: '1', arcade: a } })),
  // The status bar per kind of session (scenarios built for it).
  // Backup fixes 2026-11-18: the optional "Backing up…" chip, drawn while a backup copy runs (shipping switch is off).
  { ...chat('chat#backup-chip', 'view', 'status-bar'), scenario: 'statusbar-cc', params: { backupChip: '1', backupCopy: '1' } },
  ...(['statusbar-cc', 'statusbar-local', 'statusbar-metered', 'statusbar-unpriced', 'statusbar-delegated'] as const).map((sc) => ({ ...chat(`chat#${sc}`, 'view', 'status-bar'), scenario: sc })),
  // The /usage card of a chat with one edit too large to count (the lines total says so).
  { ...chat('chat#usage-large-change', 'view'), scenario: 'usage-large-change' as const,
    open: [{ do: 'type', target: { role: 'textbox', label: 'Message your assistant...' }, text: '/usage' }, '/usage Show native Usage card'] },
  // A read that fails when the screen opens (?fail=<channel>).
  { ...chat('chat/skills#load-failed', 'drawer', 'error-state'), params: { fail: 'skills.list' } },
  { ...chat('chat/tags#load-failed', 'dialog', 'error-state'), params: { fail: 'tags.list' } },
  { ...chat('chat/close-session#meta-unreadable', 'dialog', 'error-state'), params: { fail: 'session.getMeta' } },
  // error-notices-1 (2026-10-12): more of the app's "couldn't load" notices, so every
  // screen family's error box can be seen (the Resume list).
  { ...chat('chat/resume#load-failed', 'dialog', 'error-state'), params: { fail: 'session.browse' } },
  // Each game, signed in (a friend online). Chess and Connect 4 land on a board by
  // autoplay; autoplay=0 keeps them in the lobby, where the head-to-head record shows.
  { ...chat('chat/games/flappy', 'pane', 'games'), params: { signedIn: '1' } },
  { ...chat('chat/games/flappy#alone', 'pane', 'games'), params: { signedIn: '1', arcade: 'alone' } },
  // Card #134: the online scores read fails for a signed-in player (the picker and the board each say so).
  { ...chat('chat/games#scores-failed', 'pane', 'games', 'error-state'), params: { signedIn: '1', fail: 'arcade.status,arcade.leaderboard' } },
  { ...chat('chat/games/flappy#scores-failed', 'pane', 'games', 'error-state'), params: { signedIn: '1', fail: 'arcade.status,arcade.leaderboard' } },
  { ...chat('chat/games/flappy/play', 'pane', 'games'), params: { signedIn: '1' } },
  { ...chat('chat/games/2048', 'pane', 'games'), params: { signedIn: '1' } },
  { ...chat('chat/games/chess', 'pane', 'games'), params: { signedIn: '1' } },
  { ...chat('chat/games/chess/lobby', 'pane', 'games'), params: { signedIn: '1', autoplay: '0' } },
  { ...chat('chat/games/connect-four', 'pane', 'games'), params: { signedIn: '1' } },
  { ...chat('chat/games/connect-four/lobby', 'pane', 'games'), params: { signedIn: '1', autoplay: '0' } },
  // Overnight bug hunt (2026-12-10): the game server ended the room — a notice in place of the board, one per kind of ending.
  ...([['other-device', 4001], ['time-limit', 4010], ['idle', 4011], ['signed-out', 4014], ['unknown', 4099]] as const).map(([k, code]) => ({
    ...chat(`chat/games/connect-four#ended-${k}`, 'pane', 'games', 'error-state'), params: { signedIn: '1', roomEnd: String(code) }, waitMs: 2_000, newIn: 'after' as const,
    mark: 'chat/games/connect-four',
  })),
  // The friends panel's states (backlog row 11; mock-shim `?friends=`): four friends with every
  // status, none yet, a request each way; then a phone and a 640×480 window. The chess lobby with
  // the same four friends shows a winning, a losing, an even and a never-played record.
  { ...chat('chat/games#friends', 'pane', 'games'), params: { signedIn: '1', friends: 'many' } },
  // Card #134 batch 2: the friends read refused (opened, so the list area shows).
  { ...chat('chat/games#friends-failed', 'pane', 'games', 'error-state'), params: { signedIn: '1', friendsOpen: '1', fail: 'social.listFriends' } },
  { ...chat('chat/games#no-friends', 'pane', 'games'), params: { signedIn: '1', friends: 'none' } },
  // Opened (it starts folded) so its rows compare with round 1's always-open card.
  { ...chat('chat/games#requests', 'pane', 'games'), params: { signedIn: '1', friends: 'requests', friendsOpen: '1' } },
  { ...chat('chat/games#phone', 'pane', 'games', 'narrow'), viewport: { width: 390, height: 844 }, params: { signedIn: '1', friends: 'many' } },
  { ...chat('chat/games#signed-out-phone', 'pane', 'games', 'narrow'), viewport: { width: 390, height: 844 } },
  { ...chat('chat/games#small', 'pane', 'games'), viewport: { width: 640, height: 480 }, params: { signedIn: '1', friends: 'many' } },
  { ...chat('chat/games/chess/lobby#friends', 'pane', 'games'), params: { signedIn: '1', autoplay: '0', friends: 'many' } },
  { ...chat('chat/games/chess/lobby#no-friends', 'pane', 'games'), params: { signedIn: '1', autoplay: '0', friends: 'none' } },
  { ...chat('chat/games/chess/lobby#phone', 'pane', 'games', 'narrow'), viewport: { width: 390, height: 844 }, params: { signedIn: '1', autoplay: '0', friends: 'many' }, escapeStepsBack: 'on a phone Games is a full screen; Escape inside a game goes back to the games list, as ‹ does' },
  // Round 2 (deck games-social-2): a friends list long enough to scroll and the three
  // not-connected states.
  { ...chat('chat/games#long', 'pane', 'games'), params: { signedIn: '1', friends: 'lots', friendsOpen: '1' } },
  { ...chat('chat/games#incognito', 'pane', 'games'), params: { signedIn: '1', friends: 'many', incognito: '1' } },
  // Incognito with the card opened: friends' statuses still show (hidden presence, round 5).
  { ...chat('chat/games#incognito-open', 'pane', 'games'), params: { signedIn: '1', friends: 'many', incognito: '1', friendsOpen: '1' } },
  { ...chat('chat/games#offline', 'pane', 'games'), params: { signedIn: '1', friends: 'many', network: 'offline' } },
  // Your status pill's menu open, and a friend's details popup (a Dialog, deck games-social-4).
  // The menu is opened by clicking the pill (screen list `open`), not by a practice switch.
  { ...chat('chat/games#status-menu', 'pane', 'games'), params: { signedIn: '1', friends: 'many' }, open: ['Your status: Online'] },
  { ...chat('chat/games/friend', 'dialog', 'games'), params: { signedIn: '1', friends: 'many', friendsOpen: '1' } },
  // Another computer holds this conversation: each phase of "open it here instead?".
  ...['confirm', 'force', 'undeliverable', 'claim-denied'].map((ph) => chat(`chat/takeover/${ph}`, 'dialog', 'handoff')),
  chat('chat/resume/preview', 'dialog'),
  chat('chat/resume/organize', 'dialog'),
  { ...chat('chat/resume/preview#stress', 'dialog'), scenario: 'stress' },
  // The pre-resume model picker: a fixture claudeSessionId, no real resume behind it.
  chat('chat/resume/pick-model', 'dialog'),
  { ...chat('chat/specialists', 'dialog'), session: 'wb-11' },
  // Background work (2026-10-22 status audit): a Claude Code and a native conversation that
  // left commands, a watcher and helpers running — the cards' wording, the Subagents chip's
  // real state and the Background chip and its popup (fixtures/bubbles/background-*.jsonl).
  { ...chat('chat#background-cc', 'view'), session: 'wb-1', params: { seed: 'bubbles-background-cc' } },
  { ...chat('chat#background-native', 'view'), session: 'wb-2', params: { seed: 'bubbles-background-native' } },
  { ...chat('chat#background-native-phone', 'view', 'narrow'), session: 'wb-2', params: { seed: 'bubbles-background-native' }, viewport: { width: 390, height: 844 } },
  { ...chat('chat/specialists#cc', 'dialog'), session: 'wb-1', params: { seed: 'bubbles-background-cc' } },
  { ...chat('chat/background#cc', 'dialog'), newIn: 'after', session: 'wb-1', params: { seed: 'bubbles-background-cc' } },
  // Helpers and a command started further back than the loaded part of the chat (2026-12-19), and everything finished.
  { ...chat('chat#background-far-cc', 'view'), session: 'wb-1', params: { seed: 'bubbles-background-far-cc' } },
  { ...chat('chat/specialists#far-cc', 'dialog'), session: 'wb-1', params: { seed: 'bubbles-background-far-cc' } },
  { ...chat('chat/background#far-cc', 'dialog'), session: 'wb-1', params: { seed: 'bubbles-background-far-cc' } },
  { ...chat('chat#background-done-cc', 'view'), session: 'wb-1', params: { seed: 'bubbles-background-done-cc' } },
  { ...chat('chat/background#native', 'dialog'), newIn: 'after', session: 'wb-2', params: { seed: 'bubbles-background-native' } },
  // One card per management call (a note, a status check, a stop…), so each card's own words show.
  { ...chat('chat#manage-cc', 'view'), session: 'wb-1', params: { seed: 'bubbles-manage-cc' } },
  { ...chat('chat#manage-native', 'view'), session: 'wb-2', params: { seed: 'bubbles-manage-native' } },
  { ...chat('chat/update', 'dialog'), params: { update: 'available' } },
  // No update waiting (the version chip's "What's new"): every version's notes, and never the
  // file's own title, intro or empty [Unreleased] heading (Destin, 2026-11-22).
  { ...chat('chat/update#up-to-date', 'dialog'), params: { update: 'none' } },
  // Automatic updates (#183): the update already downloaded in the background — the chip, the
  // popup's Restart to update, the password variant, and the close-window prompt it raises
  // when chats are open (closing it cancels the restart).
  { ...chat('chat#update-ready', 'view'), params: { update: 'ready' } },
  { ...chat('chat/update#ready', 'dialog'), params: { update: 'ready' } },
  { ...chat('chat/update#ready-password', 'dialog'), params: { update: 'ready-password' } },
  { ...chat('chat/update#ready-manual', 'dialog'), params: { update: 'ready', autoInstall: 'off' } },

  // Actual panel driven through its launch callback; only the backend is faked.
  ...['authorizing', 'installing', 'restarting', 'failed', 'timeout'].map(phase => ({
    ...chat(`chat/update#${phase}`, 'dialog', 'update-install'),
    params: { update: 'available', updateInstall: phase },
    open: ['Launch installer'],
  })),
  { ...chat('chat/update#installing-phone', 'dialog', 'narrow'),
    params: { update: 'available', updateInstall: 'installing' },
    open: ['Launch installer'], viewport: { width: 390, height: 844 } },
  // The update's download failed: the notice box with its sentence, Open in browser instead and
  // Try again, in the Update button's place (small-fixes-2).
  { ...chat('chat/update#download-failed', 'dialog', 'error-state'), params: { update: 'available', fail: 'update.download' }, open: ['Update now…'] },
  // Files in the viewer: a chart image, a diagram, a PDF (fixture files).
  chat('chat/files/open/a-sent-chart', 'pane', 'viewer'),
  chat('chat/files/open/a-sent-diagram', 'pane', 'viewer'),
  chat('chat/files/open/a-sent-pdf', 'pane', 'viewer'),
  // Office (design stage): a Word file's quick preview, then Edit in place.
  chat('chat/files/open/a-sent-plan', 'pane', 'viewer', 'office'),
  chat('chat/files/edit/a-sent-plan', 'pane', 'viewer', 'office'),
  // The reading view of the Word and Excel files whose comments office/*-comments shows in
  // Office's own panel — the two are compared side by side (finish plan Task 6).
  chat('chat/files/open/a-launch-brief', 'pane', 'viewer'),
  { ...chat('chat/files/open/a-launch-brief#collapsed-comments', 'pane', 'viewer'),
    open: ['Comments 3', 'Shrink panel',
      { do: 'hover', target: { role: 'clickable', label: 'Beta opens to 500 customers on March 10' } }],
    waitMs: 600 },
  // Git review (Review changes): a commit card opened and pointed at — the card lights as one,
  // no hard line above the changes (submit-ticket-5#ST5-Q2). Marked by the drawer itself
  // ('chat/files'): the review replaces the viewer, whose own mark goes with it.
  { ...chat('chat/files/open/a-launch-brief#git-review', 'pane', 'viewer'), mark: 'chat/files',
    open: ['Review changes', '▸ a1b2c3d chat: cache the per-session selector…', { do: 'hover', target: { role: 'button', labelStarts: '▸ a1b2c3d chat: cache the per-session selector' } }] },
  // Card #134 round 4: the review's first read fails, so the area says so with Try again (the Before has the header over a blank timeline).
  { ...chat('chat/files/open/a-launch-brief#git-review-failed', 'pane', 'viewer', 'error-state'), mark: 'chat/files', params: { fail: 'git.fileReview' }, open: ['Review changes'] },
  chat('chat/files/open/a-q3-sales-comments', 'pane', 'viewer'),
  // WHY exercise the actual Add comment action rather than seed an already-open draft.
  { ...chat('chat/files/open/a-q3-sales-comments#new-comment', 'pane', 'viewer'),
    open: [
      { do: 'right-click', target: { role: 'clickable', labelStarts: 'A B C D E F G H I J K L' } },
      { do: 'click', target: { role: 'menuitem', label: 'Add comment' } },
    ] },
];
