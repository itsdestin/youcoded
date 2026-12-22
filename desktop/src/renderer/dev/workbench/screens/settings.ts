// Settings: the drawer and every dialog it opens.
import type { ScreenEntry } from './types';

const settings = (name: string, ...tags: string[]): ScreenEntry => ({ name, tags: ['settings', ...tags] });

// ── Submit a ticket: practice steps ──────────────────────────────────────────────
const TICKET = 'settings/development/bug-report';
const TYPE_TITLE = { do: 'type', target: { role: 'textbox', label: 'Title' }, text: 'Settings text is cut off on my phone' };
const TYPE_DESCRIPTION = { do: 'type', target: { role: 'textbox', label: 'Description' },
  text: 'On my phone, Settings → Sound cuts off the right edge of the Volume card. I expected it to fit the screen.' };
const TICK_LOGS = { do: 'click', target: { role: 'switch', label: 'Include recent logs' } };
const TICK_FILES = { do: 'click', target: { role: 'switch', label: 'Finish with attachments in GitHub' } };
const FILL = [TYPE_TITLE, TYPE_DESCRIPTION];
const REVIEW = 'Review ticket';
const SEND = 'Submit public ticket';
const AI = 'Optional AI help';
const HAND_OVER = 'Let your assistant try to fix it';
const PHONE = { width: 390, height: 844 };
// WHY from the Provider box: it is in view at any window size. The rest of the form is below the fold until the page is scrolled,
// and each provider card added above pushes it further down (the Antigravity card hid "Name", where this scroll used to start).
const DOWN_TO_FORM = { do: 'scroll' as const, target: { role: 'combobox', label: 'Provider' }, dir: 'down' as const, times: 2 };
const TO_ADD_FORM = { do: 'scroll' as const, dir: 'down' as const, times: 4 };
const SMALL = { width: 640, height: 480 };
const ticket = (state: string, extra: Partial<ScreenEntry>): ScreenEntry => ({ ...settings(`${TICKET}#${state}`, 'dialog', 'ticket'), ...extra });
const TICKET_STATES: readonly ScreenEntry[] = [
  ticket('feature', { open: [{ do: 'click', target: { role: 'tab', label: 'Feature' } }] }),
  ticket('filled', { open: FILL }),
  ticket('filled-all', { open: [...FILL, TICK_LOGS, TICK_FILES] }),
  ticket('from-error', { params: { reportFrom: 'error' } }),
  ticket('review', { open: [...FILL, REVIEW] }),
  ticket('review-logs', { open: [...FILL, TICK_LOGS, REVIEW] }),
  ticket('review-files', { open: [...FILL, TICK_FILES, REVIEW] }),
  ticket('review-error', { params: { reportFrom: 'error' }, open: [...FILL, REVIEW, { do: 'click', target: { role: 'button', label: 'The error you saw From Office' } }] }),
  ticket('review-ai', { open: [...FILL, REVIEW, AI] }),
  ticket('review-logs-open', { open: [...FILL, TICK_LOGS, REVIEW, { do: 'click', target: { role: 'button', label: 'Recent logs 4 lines — open to read or remove anything private' } }] }),
  ticket('sending', { params: { ticket: 'hold' }, open: [...FILL, REVIEW, SEND] }),
  ticket('sent', { open: [...FILL, REVIEW, SEND] }),
  ticket('browser', { open: [...FILL, TICK_FILES, REVIEW, 'Continue in GitHub'] }),
  ticket('failed', { scenario: 'refused', open: [...FILL, REVIEW, SEND] }),
  ticket('offline', { params: { network: 'offline' }, open: [...FILL, REVIEW, SEND] }),
  // The hand-over to Contribute (submit-ticket-3#ST3-Q1): what you see, with no copy yet,
  // with one already on this computer, while it downloads, and once the assistant started.
  ticket('handover', { open: [...FILL, REVIEW, AI, HAND_OVER] }),
  ticket('handover-ready', { params: { devCopy: 'ready' }, open: [...FILL, REVIEW, AI, HAND_OVER] }),
  ticket('handover-downloading', { params: { ticket: 'hold' }, open: [...FILL, REVIEW, AI, HAND_OVER, 'Download and start'] }),
  ticket('handed-over', { params: { devCopy: 'ready' }, open: [...FILL, REVIEW, AI, HAND_OVER, 'Start'] }),
  ticket('phone', { viewport: PHONE, open: FILL }),
  ticket('phone-review', { viewport: PHONE, open: [...FILL, TICK_LOGS, REVIEW] }),
  ticket('small', { viewport: SMALL, open: FILL }),
  ticket('small-review', { viewport: SMALL, open: [...FILL, TICK_LOGS, REVIEW] }),
];

// The wizard's own ✕ and Escape both return to Backup & sync's main view (SyncSetupWizard
// useEscClose → onClose); the popup stays open.
const WIZARD_ESCAPE = 'the add-a-backup wizard returns to Backup & sync';

export const SETTINGS: readonly ScreenEntry[] = [
  settings('settings', 'drawer'),
  // Phone places (2026-12-10): Settings on a phone, its head the ☰ menu page's.
  { ...settings('settings#phone', 'drawer', 'narrow'), viewport: { width: 390, height: 844 }, params: { platform: 'android' } },
  // The tab bar raised on a phone screen: the page pushed up under the head by the bar's rise (PhoneTabBar).
  { ...settings('settings#phone-raised', 'drawer', 'narrow'), viewport: { width: 390, height: 844 }, params: { platform: 'android' }, open: ['Show games and pinned pages'], newIn: 'after' as const, escapeStepsBack: 'Back or Escape lowers the tab bar first; the screen stays' },
  // Waiting-notice T5: "Build new theme with Claude" with no chat open opens the new-chat window (folder, model) with the theme builder waiting.
  { ...settings('settings/theme-new-chat', 'dialog'), newIn: 'after' as const },
  settings('settings/account', 'dialog'),
  // WHY (2026-09-29): the signed-in Account view was never photographed, so it
  // missed the card sweep — Destin found it bare in the live app.
  { ...settings('settings/account#signed-in', 'dialog'), params: { signedIn: '1' } },
  // WHY (2026-11-02 rework 3): Sign out everywhere now sits one level down, in the Danger zone on Edit account, beside Delete
  // account - the app's own pattern for a destructive action. Three states: the Danger zone, the delete two-step it copies (the
  // reference), and the sign-out-everywhere confirm.
  // WHY no newIn on the Danger zone itself (round-4 deck A-1b: "i need to review all of these surfaces"): the Danger zone
  // exists before this work too (Delete account alone), so a before/after pair must photograph both sides.
  { ...settings('settings/account#danger-zone', 'dialog'), params: { signedIn: '1' }, open: ['Edit account', { do: 'scroll', dir: 'down', times: 4 }] },
  { ...settings('settings/account#sign-out-everywhere', 'dialog'), params: { signedIn: '1' }, open: ['Edit account', { do: 'scroll', dir: 'down', times: 4 }, 'Sign out everywhere'], newIn: 'after' },
  { ...settings('settings/account#delete-account', 'dialog'), params: { signedIn: '1' }, open: ['Edit account', { do: 'scroll', dir: 'down', times: 4 }, 'Delete account'] },
  settings('settings/account/connections', 'dialog'),
  { ...settings('settings/assistant', 'dialog'), sameAs: { name: 'settings/assistant/general', why: 'the panel opens on its General page' } },
  settings('settings/assistant/general', 'dialog'),
  // Card #267 task 9: the Read-aloud voice card beside Session naming, on Built-in and on Cloud.
  { ...settings('settings/assistant/general#read-aloud-voice', 'dialog'), open: [{ do: 'scroll', dir: 'down', times: 1 }], newIn: 'after' as const },
  // 2026-12-20 two-tab card: one dropdown, a play button on every row. Linux default (basic voice), Windows default (device voices), the basic voice not downloaded, each with the list open; then phone width.
  { ...settings('settings/assistant/general#read-aloud-voice-open', 'dialog'), open: [{ do: 'scroll', dir: 'down', times: 1 }, 'Read-aloud voice'], newIn: 'after' as const },
  // 2026-12-22 voices in other languages: a Spanish one chosen, the list open on it (Spanish downloaded, French and the rest still to download).
  { ...settings('settings/assistant/general#read-aloud-voice-languages', 'dialog'), params: { readAloudVoice: 'es/mateo' }, open: [{ do: 'scroll', dir: 'down', times: 1 }, 'Read-aloud voice'], newIn: 'after' as const },
  { ...settings('settings/assistant/general#read-aloud-voice-languages-phone', 'dialog'), params: { readAloudVoice: 'es/mateo' }, viewport: { width: 390, height: 844 }, open: [{ do: 'scroll', dir: 'down', times: 1 }, 'Read-aloud voice'], newIn: 'after' as const },
  { ...settings('settings/assistant/general#read-aloud-voice-windows', 'dialog'), params: { readAloudOs: 'windows' }, open: [{ do: 'scroll', dir: 'down', times: 1 }], newIn: 'after' as const },
  { ...settings('settings/assistant/general#read-aloud-voice-windows-open', 'dialog'), params: { readAloudOs: 'windows' }, open: [{ do: 'scroll', dir: 'down', times: 1 }, 'Read-aloud voice'], newIn: 'after' as const },
  { ...settings('settings/assistant/general#read-aloud-voice-basic-offer', 'dialog'), params: { readAloudDemo: 'basic-offer' }, open: [{ do: 'scroll', dir: 'down', times: 1 }], newIn: 'after' as const },
  { ...settings('settings/assistant/general#read-aloud-voice-basic-offer-open', 'dialog'), params: { readAloudDemo: 'basic-offer' }, open: [{ do: 'scroll', dir: 'down', times: 1 }, 'Read-aloud voice'], newIn: 'after' as const },
  { ...settings('settings/assistant/general#read-aloud-voice-cloud', 'dialog'), params: { readAloudDemo: 'cloud' }, open: [{ do: 'scroll', dir: 'down', times: 1 }], newIn: 'after' as const },
  { ...settings('settings/assistant/general#read-aloud-voice-openrouter', 'dialog'), params: { readAloudDemo: 'openrouter' }, open: [{ do: 'scroll', dir: 'down', times: 1 }], newIn: 'after' as const },
  // Read-aloud tiers (2026-12-13): This device's own voice (with voices, and with none), the Android app (no basic voice, says why), and the phone-width card of each tier.
  { ...settings('settings/assistant/general#read-aloud-voice-device', 'dialog'), params: { readAloudDemo: 'device' }, open: [{ do: 'scroll', dir: 'down', times: 1 }], newIn: 'after' as const },
  { ...settings('settings/assistant/general#read-aloud-voice-device-novoice', 'dialog'), params: { readAloudDemo: 'novoice' }, open: [{ do: 'scroll', dir: 'down', times: 1 }], newIn: 'after' as const },
  { ...settings('settings/assistant/general#read-aloud-voice-android', 'dialog'), params: { readAloudDemo: 'phone', platform: 'android' }, open: [{ do: 'scroll', dir: 'down', times: 1 }], newIn: 'after' as const },
  ...(['', '-device', '-cloud', '-android', '-windows', '-basic-offer'] as const).map((k) => ({
    ...settings(`settings/assistant/general#read-aloud-voice${k}-phone`, 'dialog', 'narrow'),
    params: (k === '-device' ? { readAloudDemo: 'device' } : k === '-cloud' ? { readAloudDemo: 'cloud' } : k === '-android' ? { readAloudDemo: 'phone', platform: 'android' } : k === '-windows' ? { readAloudOs: 'windows' } : k === '-basic-offer' ? { readAloudDemo: 'basic-offer' } : {}) as Record<string, string>,
    viewport: PHONE, open: [{ do: 'scroll' as const, dir: 'down' as const, times: 1 }], newIn: 'after' as const,
    // WHY sameAs: on a phone the device voice IS the phone's own voice, so the two demos draw the same card.
    ...(k === '-device' ? { sameAs: { name: 'settings/assistant/general#read-aloud-voice-android-phone', why: "a phone's device voice is its own Android voice" } } : {}),
  })),
  { ...settings('settings/assistant/general#read-aloud-voice-open-phone', 'dialog', 'narrow'), viewport: PHONE, open: [{ do: 'scroll' as const, dir: 'down' as const, times: 1 }, 'Read-aloud voice'], newIn: 'after' as const },
  // The approved Read-aloud voice list (deck 2026-12-21: grouped, with the Talking speed slider), open in each state. The mock's `readAloudVoices` says what is on the computer:
  // none = the basic voice not downloaded yet; downloading = the basic voice at 42 percent; absent = downloaded (a click on a row's Play puts that row mid-sample).
  ...([['none-open', { readAloudVoices: 'none' }, []], ['downloading-open', { readAloudVoices: 'downloading' }, []],
    ['ready-open-playing', {}, [{ do: 'click' as const, target: { role: 'button', label: 'Play a sample of Bruno (man)' } }]]] as const).map(([st, params, extra]) => ({
    ...settings(`settings/assistant/general#read-aloud-list-${st}`, 'dialog'), params: params as Record<string, string>,
    open: [{ do: 'scroll' as const, dir: 'down' as const, times: 1 }, 'Read-aloud voice', ...extra], newIn: 'after' as const,
    // WHY sameAs: 'nothing downloaded' with the list open is the same state the older basic-offer demo opens.
    ...(st === 'none-open' ? { sameAs: { name: 'settings/assistant/general#read-aloud-voice-basic-offer-open', why: 'both show the list before the basic voice is downloaded' } } : {}),
  })),
  // phone width, list open (nothing downloaded)
  { ...settings('settings/assistant/general#read-aloud-list-none-open-phone', 'dialog', 'narrow'), params: { readAloudVoices: 'none' } as Record<string, string>, viewport: PHONE, open: [{ do: 'scroll' as const, dir: 'down' as const, times: 1 }, 'Read-aloud voice'], newIn: 'after' as const },
  // the closed card with the Talking speed slider
  { ...settings('settings/assistant/general#read-aloud-speed', 'dialog'), open: [{ do: 'scroll' as const, dir: 'down' as const, times: 1 }], newIn: 'after' as const, sameAs: { name: 'settings/assistant/general#read-aloud-voice', why: 'the Talking speed slider sits in the closed voice card' } },
  // Card #134 batch 2: the web-search options read refused (the block sits at the foot of General).
  { ...settings('settings/assistant/general#search-failed', 'dialog', 'error-state'), params: { fail: 'search.list' }, open: [{ do: 'scroll', dir: 'down', times: 8 }] },
  settings('settings/assistant/cloud', 'dialog'),
  // WHY a scroll first on the two that are marked by the whole page: shoot scrolls to the page's mark, not the form, and the Antigravity
  // card's plan bars pushed the Add provider form below the first screenful.
  // Custom providers (2026-10-20): Add provider — empty, searching, a service picked,
  // a typed address, then the rows it closes onto (checked OK, and a refused key).
  { ...settings('settings/assistant/cloud/add-provider', 'dialog'), newIn: 'after' },
  { ...settings('settings/assistant/cloud/add-provider#search', 'dialog'), newIn: 'after', open: [{ do: 'type', target: { role: 'combobox', label: 'Provider' }, text: 'incep' }] },
  { ...settings('settings/assistant/cloud/add-provider#picked', 'dialog'), newIn: 'after', open: [{ do: 'type', target: { role: 'combobox', label: 'Provider' }, text: 'incep' }, { do: 'click', target: { role: 'option', label: 'Inception (api.inceptionlabs.ai)' } }] },
  // Round 2: the picked service's Models fold opened (review-1#R-3: models as cards).
  { ...settings('settings/assistant/cloud/add-provider#models', 'dialog'), newIn: 'after', open: [{ do: 'type', target: { role: 'combobox', label: 'Provider' }, text: 'incep' }, { do: 'click', target: { role: 'option', label: 'Inception (api.inceptionlabs.ai)' } }, DOWN_TO_FORM, { do: 'click', target: { role: 'button', labelStarts: '4 supported models' } }] },
  { ...settings('settings/assistant/cloud/add-provider#other', 'dialog'), newIn: 'after', open: [{ do: 'type', target: { role: 'combobox', label: 'Provider' }, text: 'other' }, { do: 'key', key: 'Enter' }] },
  { ...settings('settings/assistant/cloud/add-provider#added', 'dialog'), newIn: 'after', mark: 'settings/assistant/cloud', open: [TO_ADD_FORM, { do: 'type', target: { role: 'combobox', label: 'Provider' }, text: 'incep' }, { do: 'click', target: { role: 'option', label: 'Inception (api.inceptionlabs.ai)' } }, DOWN_TO_FORM, { do: 'type', target: { role: 'textbox', label: 'API key' }, text: 'sk-inception-123' }, { do: 'click', target: { role: 'button', label: 'Add provider' } }] },
  { ...settings('settings/assistant/cloud/add-provider#refused', 'dialog', 'error-state'), newIn: 'after', mark: 'settings/assistant/cloud', open: [TO_ADD_FORM, { do: 'type', target: { role: 'combobox', label: 'Provider' }, text: 'incep' }, { do: 'click', target: { role: 'option', label: 'Inception (api.inceptionlabs.ai)' } }, DOWN_TO_FORM, { do: 'type', target: { role: 'textbox', label: 'API key' }, text: 'sk-fake-key' }, { do: 'click', target: { role: 'button', label: 'Add provider' } }] },
  settings('settings/assistant/local', 'dialog'),
  // Card #134 batch 2: the installed-models read refused — the list says so instead of dropping the group.
  { ...settings('settings/assistant/local#list-failed', 'dialog', 'error-state'), params: { fail: 'models.installed' } },
  // Overnight bug hunt (2026-12-10): the engine's status read failed — the card says so with Try again instead of staying blank.
  { ...settings('settings/assistant/local#engine-status-failed', 'dialog', 'error-state'), params: { fail: 'engine.status' }, newIn: 'after' as const },
  settings('settings/assistant/local/engine-advanced', 'dialog'),
  // Failures with their Try again (small-fixes-1): the engine's set-up check, and a model download
  // that could not start — each was a red box with nothing to press.
  { ...settings('settings/assistant/local/engine-advanced#check-failed', 'dialog', 'error-state'), params: { fail: 'engine.prereqs' }, open: ['Set up'] },
  { ...settings('settings/assistant/local#download-failed', 'dialog', 'error-state'), params: { fail: 'models.download' }, open: ['Download'] },
  // The one installed model with a load-failure state (mock-shim switch by model id).
  // Card #45: the "before you download" popup a Gemma model's Download opens (Cancel / Download).
  { ...settings('settings/assistant/local/gemma-terms', 'dialog'), newIn: 'after' as const },
  settings('settings/assistant/local/model-settings', 'dialog'),
  settings('settings/assistant/cloud/claude-code/sign-out', 'dialog'),
  settings('settings/assistant/cloud/antigravity/sign-out', 'dialog'),
  { ...settings('settings/assistant/cloud/antigravity/remove-plugin', 'dialog'), newIn: 'after' as const },
  settings('settings/assistant/cloud/openrouter/key', 'dialog'),
  settings('settings/assistant/permissions', 'dialog'),
  // A folder opened and pointed at: the card lights as one (the ST4-2 sweep).
  // Scrolls first: the backup warning at the top of the modes card (backup-warning-1) pushed the
  // folder rows below the fold at 1440×900.
  { ...settings('settings/assistant/permissions#folder-open-hover', 'dialog', 'fold'), open: [{ do: 'scroll', dir: 'down', times: 3 }, 'youcoded /home/destin/youcoded-dev/youcoded 7 ▸', { do: 'hover', target: { role: 'button', label: 'youcoded /home/destin/youcoded-dev/youcoded 7 ▾' } }] },
  // "Commands that never ask": the closed fold opened, to show the plain-words list (2026-10-31).
  { ...settings('settings/assistant/permissions#never-ask-open', 'dialog', 'fold'), open: [{ do: 'scroll', dir: 'down', times: 2 }, 'Look-only commands Used in Ask first and Auto edit. Checking things ne'] },
  settings('settings/assistant/permissions/skip-confirm', 'dialog'),
  settings('settings/assistant/specialists', 'dialog'),
  // error-notices-1 (2026-10-12): a setting that couldn't load (one line + Retry), and a
  // general error with Report bug / Diagnose (Permissions).
  { ...settings('settings/assistant/specialists#load-failed', 'dialog', 'error-state'), params: { fail: 'specialists.getDelegatedModels' } },
  { ...settings('settings/assistant/permissions#load-failed', 'dialog', 'error-state'), params: { fail: 'permissions.list' }, open: [{ do: 'scroll', dir: 'down', times: 3 }] },
  { ...settings('settings/assistant/general#step-guard-failed', 'dialog', 'error-state'), params: { fail: 'native.getStepGuard' }, open: [{ do: 'scroll', dir: 'down', times: 2 }] },
  settings('settings/appearance', 'dialog'),
  // The two Appearance folds, now the shared FoldRow (submit-ticket-5 proposal 1).
  { ...settings('settings/appearance#custom-open', 'dialog', 'fold'), open: ['Additional customizations Message bubbles, corners, glass, particles', { do: 'scroll', dir: 'down', times: 2 }] },
  { ...settings('settings/appearance#finetune-open', 'dialog', 'fold'), open: ['Additional customizations Message bubbles, corners, glass, particles', { do: 'scroll', dir: 'down', times: 8 }, 'Fine-tune glass Set each blur and see-through level', { do: 'scroll', dir: 'down', times: 8 }] },
  settings('settings/appearance/about', 'dialog'),
  settings('settings/buddy', 'dialog'),
  settings('settings/sound', 'dialog'),
  // Only a two-graphics-chip computer shows this row; `gpus=2` makes the practice app one.
  { ...settings('settings/performance', 'dialog'), params: { gpus: '2' } },
  // Folds opened (the shared fold opens inside its box — submit-ticket-2#ST2-Q1).
  { ...settings('settings/performance#fold-open', 'dialog', 'fold'), params: { gpus: '2' }, open: ['Why YouCoded uses the discrete GPU'] },
  { ...settings('settings/performance#fold-open-hover', 'dialog', 'fold'), params: { gpus: '2' }, open: ['Why YouCoded uses the discrete GPU', { do: 'hover', target: { role: 'button', label: 'Why YouCoded uses the discrete GPU' } }], sameAs: { name: 'settings/performance#fold-open', why: 'only the pointer highlight differs, a faint tint the look-alike check may not count' } },
  // The Browser (2026-10-13): a page of Assistant settings on the computer's own window; scenes from ?browser=.
  { ...settings('settings/assistant/browser', 'dialog', 'browser'), params: { browser: 'working' } },
  { ...settings('settings/assistant/browser#no-browser', 'dialog', 'browser'), params: { browser: 'no-browser' } },
  { ...settings('settings/assistant/browser#downloading', 'dialog', 'browser'), params: { browser: 'downloading' } },
  settings('settings/sync', 'dialog', 'error-state'),
  // Card #213 (density-review D-4): on a phone Additional backups folds into one row; this is it opened.
  { ...settings('settings/sync#phone-additional-open', 'dialog', 'narrow'), viewport: { width: 390, height: 844 }, open: ['Additional backups…'], newIn: 'after' as const },
  { ...settings('settings/sync#log-open', 'dialog', 'fold'), params: { sync: 'ok' }, open: [{ do: 'scroll', dir: 'down', times: 8 }, 'Sync log', { do: 'scroll', dir: 'down', times: 8 }] },
  { ...settings('settings/sync#ok', 'dialog'), params: { sync: 'ok' } },
  // Card #134: "Back up all now" fails (sync.force rejects), so the action says so with Try again.
  // Destin N2: the same failure while the dialog is scrolled to the bottom - the notice is scrolled into view.
  { ...settings('settings/sync#back-up-failed-scrolled', 'dialog', 'error-state'), params: { sync: 'ok', fail: 'sync.force' }, open: [{ do: 'scroll', dir: 'down', times: 8 }, 'Back up all now'] },
  { ...settings('settings/sync#back-up-failed', 'dialog', 'error-state'), params: { sync: 'ok', fail: 'sync.force' }, open: [{ do: 'scroll', dir: 'down', times: 8 }, 'Back up all now', { do: 'scroll', dir: 'up', times: 8 }] },
  { ...settings('settings/sync#auth-error', 'dialog', 'error-state'), params: { sync: 'auth-error' } },
  { ...settings('settings/sync#oversize', 'dialog', 'error-state'), params: { sync: 'oversize' } },
  // A GitHub backup set up before computers stopped supporting it: shown honestly (small-fixes-2).
  { ...settings('settings/sync#github-unsupported', 'dialog'), params: { syncWarn: 'github' }, open: [{ do: 'scroll', dir: 'down', times: 8 }] },
  // Backup fixes 2026-11-18: on a phone running its own backend, a Google Drive or GitHub backup cannot copy anything, so
  // each is shown honestly with Remove. (Before: the Drive row said "Backed up" and offered Upload now.)
  { ...settings('settings/sync#phone-drive-unsupported', 'dialog'), params: { platform: 'android' }, open: [{ do: 'scroll', dir: 'down', times: 8 }], newIn: 'after' as const },
  { ...settings('settings/sync#phone-github-unsupported', 'dialog'), params: { platform: 'android', syncWarn: 'github' }, open: [{ do: 'scroll', dir: 'down', times: 8 }], newIn: 'after' as const },
  // The wizard's sign-in step when the sign-in fails: its own reason and Try again (small-fixes-2).
  { ...settings('settings/sync#add-auth-failed', 'dialog', 'error-state'), params: { syncSetup: 'auth-failed' }, escapeStepsBack: WIZARD_ESCAPE,
    open: [{ do: 'scroll', dir: 'down', times: 8 }, '＋ Add a backup', 'Google Drive…', 'Connect to Google'] },
  // A Google Drive backup that timed out: the classifier's warning with its fix button (small-fixes-2).
  { ...settings('settings/sync#backup-timeout', 'dialog', 'error-state'), params: { syncWarn: 'timeout' }, open: [{ do: 'scroll', dir: 'down', times: 8 }] },
  // Backup fixes 2026-11-18: a backup's first upload running (the row says Uploading… from the backend's own state), and
  // the three notices about the saved settings file (restored from the last saved copy / salvaged, please check / last resort).
  { ...settings('settings/sync#uploading', 'dialog'), params: { syncWarn: 'uploading' } },
  { ...settings('settings/sync#config-restored', 'dialog'), params: { syncWarn: 'restored' }, open: [{ do: 'scroll', dir: 'down', times: 8 }] },
  { ...settings('settings/sync#config-salvaged', 'dialog'), params: { syncWarn: 'salvaged' }, open: [{ do: 'scroll', dir: 'down', times: 8 }] },
  { ...settings('settings/sync#config-write-failed', 'dialog', 'error-state'), params: { syncWarn: 'write-failed' }, open: [{ do: 'scroll', dir: 'down', times: 8 }] },
  { ...settings('settings/sync#config-damaged', 'dialog', 'error-state'), params: { syncWarn: 'damaged' }, open: [{ do: 'scroll', dir: 'down', times: 8 }] },
  // Removed projects and their GitHub backups (project switcher round 2, backlog row 10).
  { ...settings('settings/sync#removed', 'dialog'), params: { sync: 'removed' }, open: [{ do: 'scroll', dir: 'down', times: 8 }] },
  // The same, folded open (Removed projects became a closed fold-out row, card #213).
  { ...settings('settings/sync#removed-open', 'dialog', 'fold'), params: { sync: 'removed' }, open: [{ do: 'scroll', dir: 'down', times: 8 }, 'Removed projects 2 projects, with their GitHub backups', { do: 'scroll', dir: 'down', times: 8 }] },
  // The (i) explainer: what Backup & sync copies, and what it does not (small-fixes-1).
  { ...settings('settings/sync#explainer', 'dialog'), open: ['What is this?'] },
  // The add-a-backup wizard's two failures (small-fixes-1): the helper tool's install, and making
  // the GitHub repository on Start backup — each a notice with Try again in its button's place.
  { ...settings('settings/sync#add-install-failed', 'dialog', 'error-state'), params: { syncSetup: 'install-failed' }, escapeStepsBack: WIZARD_ESCAPE,
    open: [{ do: 'scroll', dir: 'down', times: 8 }, '＋ Add a backup', 'Google Drive…', 'Install now'] },
  { ...settings('settings/sync#add-save-failed', 'dialog', 'error-state'), params: { syncSetup: 'save-failed' }, escapeStepsBack: WIZARD_ESCAPE,
    open: [{ do: 'scroll', dir: 'down', times: 8 }, '＋ Add a backup', 'Google Drive…', 'Connect to Google', 'Start backup'] },
  // The add-a-backup wizard's sign-in and settings steps (no Done page since small-fixes-3#SF3-5).
  { ...settings('settings/sync#add-auth', 'dialog'), escapeStepsBack: WIZARD_ESCAPE, open: [{ do: 'scroll', dir: 'down', times: 8 }, '＋ Add a backup', 'Google Drive…'] },
  { ...settings('settings/sync#add-configure', 'dialog'), escapeStepsBack: WIZARD_ESCAPE, open: [{ do: 'scroll', dir: 'down', times: 8 }, '＋ Add a backup', 'Google Drive…', 'Connect to Google'] },
  // The add-a-backup picker: Google Drive (and iCloud on Mac and Windows) — no GitHub on a computer.
  { ...settings('settings/sync#add-picker', 'dialog'), escapeStepsBack: WIZARD_ESCAPE, open: [{ do: 'scroll', dir: 'down', times: 8 }, '＋ Add a backup'] },
  // "Remove backup?" on the default fixture's one backend (drive-1).
  settings('settings/sync/remove-backend', 'dialog'),
  settings('settings/remote', 'dialog'),
  // Card #134 round 4: flipping the Enabled switch fails (the save rejects), so a box under the switch says so with Try again.
  { ...settings('settings/remote#save-failed', 'dialog', 'error-state'), params: { fail: 'remote.setConfig' }, open: [{ do: 'click', target: { role: 'switch', label: 'Remote access server enabled' } }], newIn: 'after' as const, mark: 'settings/remote' },
  // Set up, with a paired phone and a paired tablet last used a while ago (the "Last used" line; 90-day sign-out).
  { ...settings('settings/remote#devices', 'dialog'), params: { remotePreview: 'ready' }, open: [{ do: 'scroll', dir: 'down', times: 8 }] },
  // Card #216: the same list with a phone signed out after 90 unused days, kept as a quiet row with Remove.
  { ...settings('settings/remote#devices-expired', 'dialog'), params: { remotePreview: 'ready-expired' }, open: [{ do: 'scroll', dir: 'down', times: 8 }] },
  settings('settings/help', 'dialog'),
  // Scrolled to its last group, where Get beta builds and (#183) Install updates automatically sit.
  { ...settings('settings/help#updates', 'dialog'), open: [{ do: 'scroll', target: { role: 'button', labelStarts: 'Contribute to YouCoded' }, dir: 'down', times: 3 }] },
  settings('settings/development/bug-report', 'dialog'),
  // Every step and outcome of the ticket (redesign backlog 13), reached the way a person
  // reaches it: typed, ticked and clicked by "open this first". `ticket=hold` keeps a send
  // or a setup waiting; `network=offline` and the `refused` scenario fail the send.
  ...TICKET_STATES,
  settings('settings/development/contribute', 'dialog'),
  { ...settings('settings/development/contribute#walkthrough', 'dialog'), open: ['How contributing works'] },
  { ...settings('settings/development/contribute#ready', 'dialog'), params: { devCopy: 'ready' } },
  { ...settings('settings/development/contribute#downloading', 'dialog'), params: { ticket: 'hold' }, open: ['Download YouCoded’s code'] },
  // Contribute's two failures, in the guide's notice box (submit-ticket-5).
  { ...settings('settings/development/contribute#failed', 'dialog'), scenario: 'refused', open: ['Download YouCoded’s code'], waitMs: 3500 },
  { ...settings('settings/development/contribute#open-failed', 'dialog'), params: { devCopy: 'ready', devOpen: 'fail' }, open: ['Open it'] },
  { ...settings('settings/development/contribute#open-failed-details', 'dialog'), params: { devCopy: 'ready', devOpen: 'fail' }, open: ['Open it', 'Details'] },
  { ...settings('settings/development/contribute#failed-details', 'dialog'), scenario: 'refused', open: ['Download YouCoded’s code', 'Details'], waitMs: 3500 },
  settings('settings/shortcuts', 'dialog'),
  settings('settings/donate', 'dialog'),
  settings('settings/about', 'dialog'),
  // Card #134 round 4: the usage-stats setting could not be read, so the row says so with Try again (the Before has no row at all).
  { ...settings('settings/about#stats-read-failed', 'dialog', 'error-state'), params: { fail: 'analytics.getOptIn' }, newIn: 'after' as const, mark: 'settings/about' },
  { ...settings('settings/about#account-open', 'dialog', 'fold'), open: ['Your account (optional)'] },
  // The fold header's hover (submit-ticket-3#ST3-5: "not rounded"). Shoot at the normal 1.5×:
  // the pointer offset that once landed a hover one row off was fixed on 2026-10-06 (a394a871).
  { ...settings('settings/about#fold-hover', 'dialog', 'fold'), open: [{ do: 'hover', target: { role: 'button', label: 'Your account (optional)' } }], sameAs: { name: 'settings/about', why: 'only the pointer highlight differs, a faint tint the look-alike check may not count' } },
  { ...settings('settings/about#stats-open', 'dialog', 'fold'), open: ['Anonymous usage stats'] },
  // The Antigravity notice, to read again (shown where Antigravity is set up; the workbench's is signed in).
  { ...settings('settings/about#antigravity-open', 'dialog', 'fold'), open: [{ do: 'scroll', dir: 'down', times: 4 }, 'Antigravity chats'], newIn: 'after' as const },
  { ...settings('settings/about#licenses-open', 'dialog', 'fold'), open: [{ do: 'scroll', dir: 'down', times: 8 }, 'Open-source libraries'] },
  // Android-only rows (isAndroid() gates AndroidSettings vs. DesktopSettings).
  { ...settings('settings/android/connect-desktop', 'dialog'), params: { platform: 'android' } },
  // WHY page-level marks: remote clients used to have no ChatGPT card at all,
  // so before/after captures must prove the whole Cloud providers page is open.
  { ...settings('settings/assistant/cloud#android-chatgpt', 'dialog', 'sign-in'), params: { platform: 'android', chatgpt: 'signed-out' } },
  { ...settings('settings/assistant/cloud#remote-chatgpt', 'dialog', 'sign-in'), params: { connection: 'remote', chatgpt: 'signed-out' } },
  // Card #236 (sign-in expiry + no internet): the Claude card's end date, its expired state and the new Sign in for a signed-out
  // install; ChatGPT's expired state; a sign-in pressed with no internet.
  { ...settings('settings/assistant/cloud#claude-expired', 'dialog', 'sign-in'), params: { claudeCode: 'expired' } },
  { ...settings('settings/assistant/cloud#claude-signed-out', 'dialog', 'sign-in'), params: { claudeCode: 'signed-out' } },
  { ...settings('settings/assistant/cloud#claude-offline', 'dialog', 'sign-in'), params: { claudeCode: 'expired', online: '0' }, open: ['Sign in'], newIn: 'after' as const },
  { ...settings('settings/assistant/cloud#chatgpt-expired', 'dialog', 'sign-in'), params: { chatgpt: 'expired' } },
  { ...settings('settings/assistant/cloud#remote-chatgpt-account', 'dialog'), params: { connection: 'remote', chatgpt: 'signed-in', planUsage: '1' } },
  // Sign-in and key states of the cloud providers (mock-shim switches); each picture
  // scrolls to its provider's card.
  { ...settings('settings/assistant/cloud/chatgpt#signed-out', 'dialog', 'sign-in'), params: { chatgpt: 'signed-out', planUsage: '1' } },
  { ...settings('settings/assistant/cloud/chatgpt#waiting', 'dialog', 'sign-in'), params: { chatgpt: 'waiting', planUsage: '1' } },
  { ...settings('settings/assistant/cloud/chatgpt#blocked', 'dialog', 'sign-in', 'error-state'), params: { chatgpt: 'blocked', planUsage: '1' } },
  { ...settings('settings/assistant/cloud/chatgpt#official', 'dialog', 'sign-in'), params: { chatgpt: 'official', planUsage: '1' } },
  { ...settings('settings/assistant/cloud/chatgpt#reauth', 'dialog', 'sign-in'), params: { chatgpt: 'reauth', planUsage: '1' } },
  { ...settings('settings/assistant/cloud/antigravity', 'dialog'), sameAs: { name: 'settings/assistant/cloud', why: 'the Antigravity card, signed in with its plugin, is already in full view on the Cloud providers page' } },
  // The card's plan bars (agyUsageFixture in mock-shim): no figures yet, and a group's 5-hour limit used up.
  { ...settings('settings/assistant/cloud/antigravity#no-usage', 'dialog'), params: { agyUsage: 'none' }, newIn: 'after' as const },
  { ...settings('settings/assistant/cloud/antigravity#limit-reached', 'dialog'), params: { agyUsage: 'limit' }, newIn: 'after' as const },
  { ...settings('settings/assistant/cloud/antigravity#plugin-removed', 'dialog'), params: { agyPlugin: 'removed' } },
  { ...settings('settings/assistant/cloud/antigravity#plugin-waiting', 'dialog'), params: { agyPlugin: 'waiting' } },
  { ...settings('settings/assistant/cloud/antigravity#signed-out', 'dialog', 'sign-in'), params: { antigravity: 'signed-out' } },
  { ...settings('settings/assistant/cloud/antigravity#not-installed', 'dialog', 'sign-in'), params: { antigravity: 'not-installed' } },
  { ...settings('settings/assistant/cloud/antigravity#waiting', 'dialog', 'sign-in'), params: { antigravity: 'signed-out', signIn: 'waiting' }, open: ['Sign in with Google'], newIn: 'after' as const },
  { ...settings('settings/assistant/cloud/antigravity#failed', 'dialog', 'sign-in', 'error-state'), params: { antigravity: 'signed-out', signIn: 'failed' }, open: ['Sign in with Google'], waitMs: 4_000, newIn: 'after' as const },
  { ...settings('settings/assistant/cloud/openrouter#none', 'dialog', 'sign-in'), params: { openrouter: 'none', planUsage: '1' } },
  { ...settings('settings/assistant/cloud/openrouter#waiting', 'dialog', 'sign-in'), params: { openrouter: 'none', openrouterSignIn: 'waiting', planUsage: '1' } },
  { ...settings('settings/assistant/cloud/openrouter#failed', 'dialog', 'sign-in', 'error-state'), params: { openrouter: 'none', openrouterSignIn: 'failed', planUsage: '1' } },
  { ...settings('settings/assistant/cloud/openrouter#verified', 'dialog', 'sign-in'), params: { openrouter: 'verified', planUsage: '1' } },
  { ...settings('settings/assistant/cloud/openrouter#rejected', 'dialog', 'sign-in', 'error-state'), params: { openrouter: 'rejected', planUsage: '1' } },
  { ...settings('settings/assistant/cloud/openrouter#expired', 'dialog', 'sign-in', 'error-state'), params: { openrouter: 'expired', planUsage: '1' } },
  { ...settings('settings/assistant/cloud/openrouter#wrong-type', 'dialog', 'sign-in', 'error-state'), params: { openrouter: 'wrong-type', planUsage: '1' } },
  { ...settings('settings/assistant/cloud/openrouter#unchecked', 'dialog', 'sign-in'), params: { openrouter: 'unchecked', planUsage: '1' } },
];
