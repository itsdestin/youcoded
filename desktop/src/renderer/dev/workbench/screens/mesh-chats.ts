// The Mesh Resume list ("Chats on every device"), every state, computer and phone, for `shoot` and the saved click paths. The states are the practice chats of
// `?mesh=chats` (dev/workbench/mesh-chats.ts); the opened ones click through the real list like a person would. Each is an answered step of the owner's decks
// (docs/active/design/2026-11-07-mesh-sync/mesh-sync.design-chats*.json): the device chip (chats C-1/C-4), the plain opened card, the one popup for a device that is
// off (chats-3 O-1), the line a chat shows while it arrives (chats-3 D-1 a), and the chat only an off device holds (chats-3 D-2, awaiting his confirmation).
import type { ScreenEntry } from './types';

const PHONE = { width: 390, height: 844 } as const;
const PHONE_LIST = { width: 390, height: 1150 } as const;   // tall enough for every row in one picture
const DESK = { width: 1440, height: 900 } as const;
const ON = 'theme contrast pass…';                // a chat on a device that is on
const OFF = 'ask-about-this reference UX…';       // a chat on a device that is off
const AWAY = 'weekly budget review…';             // a chat only a device that is off holds
const DOWN = 'sync health primary system…';       // a chat still arriving
const OWN = 'fix chat scroll stick…';             // a chat on this device
const params = (mesh = 'chats') => ({ mesh });

const T = (name: string, extra: Partial<ScreenEntry>): ScreenEntry => ({ name, tags: ['chat', 'mesh', 'dialog'], params: params(), ...extra });
/** Computer (the card under the preview) and phone (the card opened in the list) of one state. */
const both = (name: string, steps: ScreenEntry['open'], preview = true): ScreenEntry[] => [
  T(`${preview ? 'chat/resume/preview' : 'chat/resume'}#${name}`, { viewport: DESK, ...(steps ? { open: steps } : {}) }),
  // WHY escapeStepsBack on an opened phone card: the browser's Escape peels one layer at a time (ResumeBrowser handleEscClose), and the opened card is the first layer, so the list stays open.
  T(`chat/resume#${name}-phone`, { viewport: steps ? PHONE : PHONE_LIST, ...(steps ? { open: steps, escapeStepsBack: 'the first Escape closes the opened card and leaves the Resume list open' } : {}) }),
];

const LIST: readonly ScreenEntry[] = [
  // the list: a chat here, one on a device that is on, one arriving, one on a device that is off, one only an off device holds, and one with long names
  T('chat/resume#mesh-list', { viewport: DESK }),
  T('chat/resume#mesh-list-phone', { viewport: PHONE_LIST }),
  T('chat/resume#mesh-not-available-phone', { viewport: PHONE_LIST, params: { ...params(), notAvailable: '1', phone: '1' } }),
  // with no second device the rows are exactly today's (no chip, the model back)
  T('chat/resume#mesh-solo', { viewport: DESK, params: params('chats-solo'), sameAs: { name: 'chat/resume', why: 'with no second device the list is exactly today\'s' } }),
  T('chat/resume#mesh-solo-phone', { viewport: PHONE_LIST, params: params('chats-solo') }), // WHY no sameAs: no plain phone Resume list exists to equal, and it is NOT the device-chip list (mesh-list-phone): this one shows today's list with models
  // opened cards: the normal card for a chat here, on a device that is on, and on a device that is off
  ...both('mesh-open-own', [OWN]),
  ...both('mesh-open-on', [ON]),
  ...both('mesh-open-off', [OFF]),
  // the popup after Resume session, for a device that is off, and for a chat only an off device holds (opened by the practice build; tests/mesh-chats-resume.test.tsx and the journey click it for real)
  T('chat/resume/mesh-offline', { viewport: DESK }),
  T('chat/resume/mesh-offline#phone', { viewport: PHONE, mark: 'chat/resume/mesh-offline' }),
  T('chat/resume/mesh-offline#nonet', { viewport: DESK, mark: 'chat/resume/mesh-offline', params: { ...params(), reach: 'unknown', network: 'offline' } }),
  T('chat/resume/mesh-offline#nonet-phone', { viewport: PHONE, mark: 'chat/resume/mesh-offline', params: { ...params(), reach: 'unknown', network: 'offline' } }),
  T('chat/resume/mesh-offline#noserver', { viewport: DESK, mark: 'chat/resume/mesh-offline', params: { ...params(), reach: 'unknown' } }),
  T('chat/resume/mesh-offline#unsettled', { viewport: DESK, mark: 'chat/resume/mesh-offline', params: params('chats-unsettled') }),
  T('chat/resume/mesh-offline#removed', { viewport: DESK, mark: 'chat/resume/mesh-offline', params: params('chats-removed') }),
  T('chat/resume/mesh-away', { viewport: DESK }),
  T('chat/resume/mesh-away#phone', { viewport: PHONE, mark: 'chat/resume/mesh-away' }),
  // a chat only an off device holds: the middle says it is not here yet; a chat arriving: the line with the bar and the real numbers
  ...both('mesh-open-away', [AWAY]),
  ...both('mesh-open-arriving', [DOWN]),
  // the same card left open until the chat has arrived: the conversation fills in by itself
  T('chat/resume/preview#mesh-arrived', { viewport: DESK, params: params('chats-flow'), open: [DOWN], waitMs: 8000 }),
  // a chat with a second version (mesh deck rounds 4 and 5): the popup from the split-arrow button, then the read-only view
  T('chat/resume/second-version', { viewport: DESK, waitMs: 800 }),
  T('chat/resume/second-version#phone', { viewport: PHONE, mark: 'chat/resume/second-version', waitMs: 800 }),
  T('chat/resume/second-version-read', { viewport: DESK, waitMs: 800 }),
  T('chat/resume/second-version-read#phone', { viewport: PHONE, mark: 'chat/resume/second-version-read', waitMs: 800 }),
  T('chat/resume/second-version-delete', { viewport: DESK, waitMs: 800 }),
  T('chat/resume/second-version-delete#phone', { viewport: PHONE, mark: 'chat/resume/second-version-delete', waitMs: 800 }),
  T('chat/resume#mesh-versions', { viewport: DESK, params: params('chats-versions') }),
  T('chat/resume#mesh-versions-phone', { viewport: PHONE_LIST, params: params('chats-versions') }),
  T('chat/resume/second-version#three', { viewport: DESK, mark: 'chat/resume/second-version', params: params('chats-versions'), waitMs: 800 }),
  T('chat/resume/second-version#three-phone', { viewport: PHONE, mark: 'chat/resume/second-version', params: params('chats-versions'), waitMs: 800 }),
  // sync problems: the notice in the open chat, the list it opens, and the stopped project's own confirm
  T('chat#mesh-stopped', { viewport: DESK, session: 'wb-1', params: { mesh: 'watch', watch: 'live', behind: '0', stopped: '1' }, waitMs: 800, mark: 'chat' }),
  T('chat#mesh-stopped-phone', { viewport: PHONE, session: 'wb-1', params: { mesh: 'watch-phone', watch: 'live', behind: '0', stopped: '1' }, waitMs: 800, mark: 'chat' }),
  T('chat#mesh-sync-notice', { viewport: DESK, session: 'wb-1', params: { ...params(), problems: 'some' }, waitMs: 800, mark: 'chat' }),
  T('chat#mesh-sync-notice-phone', { viewport: PHONE, session: 'wb-1', params: { ...params(), problems: 'some' }, waitMs: 800, mark: 'chat' }),
  T('chat/resume/sync-problems', { viewport: DESK, session: 'wb-1', params: { ...params(), problems: 'some' }, waitMs: 800 }),
  T('chat/resume/sync-problems#phone', { viewport: PHONE, session: 'wb-1', mark: 'chat/resume/sync-problems', params: { ...params(), problems: 'some' }, waitMs: 800 }),
  T('chat/resume/sync-problems-confirm', { viewport: DESK, session: 'wb-1', params: { ...params(), problems: 'stopped' }, waitMs: 800 }),
  T('chat/resume/sync-problems-confirm#diverged', { viewport: DESK, session: 'wb-1', mark: 'chat/resume/sync-problems-confirm', params: { ...params(), problems: 'diverged' }, waitMs: 800 }),
  T('chat/resume/sync-problems-confirm#diverged-phone', { viewport: PHONE, session: 'wb-1', mark: 'chat/resume/sync-problems-confirm', params: { ...params(), problems: 'diverged' }, waitMs: 800 }),
  T('chat/resume/sync-problems-confirm#phone', { viewport: PHONE, session: 'wb-1', mark: 'chat/resume/sync-problems-confirm', params: { ...params(), problems: 'stopped' }, waitMs: 800 }),
];
// WHY the phone entries run as the Android app (`phone=1`, dev/workbench/mesh-mock.ts): a phone's own row reads "This phone", not "This computer" (Destin).
export const MESH_CHATS: readonly ScreenEntry[] = LIST.map((e) => (/(-phone|#phone)$/.test(e.name) ? { ...e, params: { ...(e.params ?? {}), phone: '1' } } : e));
