// The screens whose "open" switch lives in App.tsx, registered for `shoot` in one
// place (shoot-mode.tsx explains the mechanism; dev/workbench/screens lists them).
//
// WHY a separate file: App.tsx is the app's largest file and has a line budget.
// One call there hands over the setters it already owns; every name lives here.
// Like every useScreenOpen, each call is a no-op outside the photo-only build.
import { openBrowserPane } from './state/browser-store';
import type { Dispatch, SetStateAction } from 'react';
import { useScreenOpen } from './shoot-mode';
import { GUIDE_STOPS } from './components/guide/guide-stops';
import { setTourStart, setTipsArmed } from './components/guide/guide-state';
import { TIPS, resetTipsForSitting, triggerTip } from './components/guide/tips';
import { HANDOFF_TAKEOVER_FAILED, LIVE_HANDOFF_UNAVAILABLE } from './utils/notice-words';
import type { ScreenNoticeData } from './components/ScreenNotice';
import type { PendingTab } from './state/pending-handoff';

type Setter<T> = Dispatch<SetStateAction<T>>;

const TAKEOVER_PHASES = ['confirm', 'force', 'undeliverable', 'claim-denied'] as const;
const FIRST_TIME_KINDS = ['skip-permissions', 'full-auto', 'small-model'] as const;

export type AppScreenSetters = {
  sessionId: string | null;
  setSettingsOpen: Setter<boolean>;
  setActiveView: Setter<'chat' | 'terminal' | 'marketplace' | 'library'>;
  setClosePromptFor: Setter<string | null>;
  openDrawer: (searchMode: boolean) => void;
  setModelPickerOpen: Setter<boolean>;
  setPreferencesOpen: Setter<boolean>;
  setResumeRequested: Setter<boolean>;
  setOpenTasksPopupOpen: Setter<boolean>;
  toggleView: (mode: 'chat' | 'terminal') => void;
  openSessionFiles: (sessionId: string) => void;
  selectSession: (id: string) => void;
  gamePanelOpen: boolean;
  toggleGamePanel: () => void;
  openProjects: () => void;
  openPagesView: () => void;
  openPagesLibrary: () => void;
  createPage: () => void;
  /** Settings' "Build new theme with Claude" with no chat open: the new-chat window with the theme builder waiting. */
  themeNewChat: () => void;
  openWelcomeForm: () => void;
  showTakeover: (phase: 'confirm' | 'force' | 'undeliverable' | 'claim-denied') => void;
  // Opens the pre-resume model picker the same way a real resume of a native
  // session with no binding yet does (handleResumeSession's native branch).
  showNativeResumeModel: () => void;
  // Fakes the main process's onCloseRequest push (App.tsx's own real trigger
  // needs a whole-app quit to race, which a browser tab can't do).
  setQuitPrompt: Setter<{ requestId: string; sessions: number; reason?: 'update' } | null>;
  // The three useFirstTimeGate() instances App.tsx owns. Each `gate` shows the
  // dialog only when its kind was never acknowledged before (localStorage) —
  // true by default in a fresh photo-only tab, so `() => {}` (never actually
  // run) is enough to force it open.
  gateSkip: (proceed: () => void) => void;
  gateSmallModel: (proceed: () => void) => void;
  gateFullAuto: (proceed: () => void) => void;
  // ThemeShareSheet's / ShareSheet's own slug/id props — same shape as above,
  // reusing marketplace/detail's and marketplace/theme-detail's fixture items.
  setPublishThemeSlug: Setter<string | null>;
  setShareSkillId: Setter<string | null>;
  // The buddy's tour (backlog row 18 needed its pictures); which stop it opens
  // on is handed over through guide-state, so App.tsx carries no extra state.
  setTourOpen: Setter<boolean>;
  // Waiting-notice T6: the two screens that now carry their own failure notice (R-screen). The resume list's notice and the
  // move-a-chat screen (a pending handoff in place of the open chat, with its sentence).
  setResumeNotice: Setter<ScreenNoticeData | null>;
  setPendingTab: Setter<PendingTab | null>;
  setHandoffNote: Setter<{ tabId: string; text: string } | null>;
  // Install on Start with a chat open: presses Start for a Claude Code session (the screen's `?installTab=1`), which adds the waiting tab.
  startInstallTab: () => void;
};

export function useAppScreens(s: AppScreenSetters): void {
  const id = s.sessionId;
  useScreenOpen('settings', () => s.setSettingsOpen(true));
  // The buddy's tour on one stop: `tour/<stop id>`. WHY (backup-warning-1): the
  // tour had no picture at all, so a change to one of its stops could not be shown.
  useScreenOpen('tour', (stop) => { setTourStart(stop); s.setTourOpen(true); }, GUIDE_STOPS.map((t) => t.id));
  // WHY (screen coverage): the buddy's tips show only at their own moment (a first tag, a first resume…). `tip/<id>` arms tips
  // in this throwaway photo tab, clears the one-per-sitting cap and raises that tip through the same triggerTip a real moment calls.
  useScreenOpen('tip', (tip) => { if (tip) { setTipsArmed(true); resetTipsForSitting(); triggerTip(tip); setTipsArmed(false); } }, TIPS.map((t) => t.id));
  // (Disarmed again at once: the arming is stored in the tab, and left on it would let the NEXT screen's own moment raise a tip over it.)
  // Not a screen: the driver selects an entry's practice session through this first.
  useScreenOpen('_select-session', (id) => { if (id) s.selectSession(id); });
  // The chat itself: nothing to open, it is where the app starts.
  useScreenOpen('chat', () => {
    s.setActiveView('chat');
    // WHY a switch, not a button click: the Start press lives inside a portal'd list; the screen only needs the press itself.
    if (new URLSearchParams(location.search).get('installTab') === '1') s.startInstallTab();
  });
  // The welcome screen shows when there is no session (its entry uses the `empty` scenario).
  useScreenOpen('welcome', () => {});
  useScreenOpen('welcome/new-session', s.openWelcomeForm);
  // The drawer in its "/" state: the slash-command search, as typing / opens it.
  useScreenOpen('chat/commands', () => s.openDrawer(true));
  // Straight to the prompt: the "don't ask again" setting would otherwise close the session.
  useScreenOpen('chat/close-session', () => { if (id) s.setClosePromptFor(id); });
  useScreenOpen('chat/skills', () => s.openDrawer(false));
  useScreenOpen('chat/model-picker', () => s.setModelPickerOpen(true));
  useScreenOpen('chat/preferences', () => s.setPreferencesOpen(true));
  // `?resumeNotice=failed` (waiting-notice T6): the very words the real resume raises when it fails, drawn inside the list with Try again.
  useScreenOpen('chat/resume', () => {
    const which = new URLSearchParams(location.search).get('resumeNotice');
    if (which === 'failed') s.setResumeNotice({ text: "Couldn't resume this conversation.", tone: 'error', retry: () => {} });
    else if (which === 'unavailable') s.setResumeNotice({ text: LIVE_HANDOFF_UNAVAILABLE, tone: 'warn' });
    s.setResumeRequested(true);
  });
  // The screen for moving a chat here, in its "failed" state, optionally with the take-over sentence (`?handoffNote=1`).
  // WHY a fixture tab with the open chat's id: App swaps the chat for this screen when the pending tab's id matches a chat tab.
  useScreenOpen('chat/handoff', () => {
    if (!id) return;
    s.setPendingTab({ tabId: id, conversationId: 'shoot-handoff', provider: 'claude', projectSlug: 'youcoded', name: 'Conversation', cwd: '/home/destin/youcoded-dev/youcoded', phase: 'failed' });
    if (new URLSearchParams(location.search).get('handoffNote') === '1') s.setHandoffNote({ tabId: id, text: HANDOFF_TAKEOVER_FAILED });
  });
  // Same fixture pattern as chat/takeover just below: a fake session/project id
  // stands in for a real native resume with no model bound yet.
  useScreenOpen('chat/resume/pick-model', s.showNativeResumeModel);
  useScreenOpen('chat/open-tasks', () => s.setOpenTasksPopupOpen(true));
  useScreenOpen('chat/terminal', () => s.toggleView('terminal'));
  useScreenOpen('chat/files', () => { if (id) s.openSessionFiles(id); });
  // The panel is a toggle: only press it when it is closed.
  useScreenOpen('chat/games', () => { if (!s.gamePanelOpen) s.toggleGamePanel(); });
  // The Browser panel's open flag lives in its own store (state/browser-store.ts).
  useScreenOpen('chat/browser', () => { if (id) openBrowserPane(id); });
  useScreenOpen('projects', s.openProjects);
  useScreenOpen('pages', s.openPagesView);
  useScreenOpen('pages/library', s.openPagesLibrary);
  useScreenOpen('pages/create', s.createPage);
  useScreenOpen('settings/theme-new-chat', s.themeNewChat);
  // "Open here instead?" when another computer holds a conversation, in each of its phases
  // (a fixture device name; no real handoff is waiting behind it).
  useScreenOpen('chat/takeover', (phase) => { if (phase) s.showTakeover(phase as 'confirm'); }, TAKEOVER_PHASES);
  useScreenOpen('marketplace', () => s.setActiveView('marketplace'));
  useScreenOpen('library', () => s.setActiveView('library'));
  // The main process's "N sessions are still running" quit confirmation —
  // faked directly since a browser tab has no whole-app quit to race it with.
  // `?quitReason=update` (#183): the same prompt raised by Restart to update, in its restart words.
  useScreenOpen('chat/quit-sessions', () => s.setQuitPrompt({ requestId: 'shoot-quit', sessions: 2,
    ...(new URLSearchParams(location.search).get('quitReason') === 'update' ? { reason: 'update' as const } : {}) }));
  // Each first-run warning, once per kind — `gate(() => {})` shows the dialog
  // (never runs `proceed`) as long as this kind was never acknowledged, true
  // by default in a fresh photo-only tab.
  useScreenOpen('chat/first-time-warning', (kind) => {
    if (kind === 'skip-permissions') s.gateSkip(() => {});
    else if (kind === 'full-auto') s.gateFullAuto(() => {});
    else if (kind === 'small-model') s.gateSmallModel(() => {});
  }, FIRST_TIME_KINDS);
  useScreenOpen('marketplace/theme-share', () => s.setPublishThemeSlug('meadow-mist'));
  useScreenOpen('marketplace/share', () => s.setShareSkillId('civic-report'));
}
