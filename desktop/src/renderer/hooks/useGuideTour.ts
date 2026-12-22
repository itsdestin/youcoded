// The first-run tour's hold on the app: which screen each stop opens, leaving it, and the tips App itself raises.
import { useAppPlaces } from './useAppPlaces';
import { guardProjectEditor } from '../components/artifact-views/dirty-editor-guard';
import React, { useEffect, useRef, useCallback } from 'react';
import { useSessionIsThinking } from '../state/chat-context';
import { getCapabilities } from '../platform';
import { findGuideAnchor } from '../components/guide/GuideRing';
import { requestGuideReset } from '../components/guide/guide-events';
import { bumpCounter, guideDoneAt, markGuideDone } from '../components/guide/guide-state';
import { triggerTip } from '../components/guide/tips';
import type { GuideScreen } from '../components/guide/guide-stops';
import type { ArtifactAction } from '../state/artifact-actions';

export function useGuideTour({ sessionId, sessionCount, hasResumable, isFirstRun, tourOpen, setTourOpen, welcomeFormOpen,
  openWelcomeForm, places, dispatchArtifact }: {
  sessionId: string | null;
  sessionCount: number;
  hasResumable: boolean | null;
  isFirstRun: boolean | null;
  tourOpen: boolean;
  setTourOpen: (open: boolean) => void;
  welcomeFormOpen: boolean;
  openWelcomeForm: () => void;
  places: ReturnType<typeof useAppPlaces>;
  dispatchArtifact: React.Dispatch<ArtifactAction>;
}) {
  const { settingsOpen, setSettingsOpen, closeSettings, setProvidersAutoOpen, setResumeRequested, setActiveView } = places;
  // What each tour stop's screen means in THIS app. The tour names screens
  // (guide-stops.ts); only App knows the state that opens them, so the mapping
  // lives here and reuses the exact setters every button already uses.
  const lastGuideScreen = useRef<GuideScreen | null>(null);
  const openGuideScreen = useCallback((screen: GuideScreen) => {
    // Two stops in a row on the same screen (Projects, then Files) keep it
    // open instead of closing and reopening it between them (UX tester, U6).
    const previous = lastGuideScreen.current;
    lastGuideScreen.current = screen;
    if (previous === screen) return;
    const closeAll = () => {
      closeSettings(); setResumeRequested(false);
      guardProjectEditor(() => dispatchArtifact({ type: 'PROJECT_VIEW_CLOSED' }));
      dispatchArtifact({ type: 'PAGE_VIEW_CLOSED' });
      setActiveView('chat');
      // The drawer's own dialogs (Assistant settings, Appearance, Help) keep
      // their open state across the drawer closing; tell them to close too.
      requestGuideReset();
    };
    switch (screen) {
      case 'welcome': closeAll(); break;
      case 'welcome-form': closeAll(); if (sessionCount === 0 && !welcomeFormOpen) openWelcomeForm(); break;
      case 'projects': closeAll(); dispatchArtifact({ type: 'PROJECT_VIEW_OPENED' }); break;
      case 'settings:cloud': closeAll(); setProvidersAutoOpen(true); setSettingsOpen(true); break;
      // Appearance and Help are dialogs the settings drawer opens from a row,
      // with no auto-open prop of their own. The tour presses the real row
      // once the drawer has slid in (its transition is ~300ms), so what opens
      // is exactly what a person's own press opens.
      case 'settings:appearance':
      case 'settings:help': {
        closeAll(); setSettingsOpen(true);
        const row = screen === 'settings:help' ? 'help' : 'appearance';
        setTimeout(() => findGuideAnchor(row)?.querySelector('button')?.click(), 350);
        break;
      }
    }
  }, [sessionCount, welcomeFormOpen, openWelcomeForm]);
  // Three tip moments App itself owns (the rest fire from the screen they are
  // about — SessionDrawer, CloseSessionPrompt, ModelPicker, ErrorState):
  // Resume, when there is a session to pick up and none is open; the floater,
  // on the third launch of a desktop; themes, the first time Settings opens a
  // day or more after the tour. triggerTip refuses anything not yet earned.
  useEffect(() => {
    if (isFirstRun !== false || tourOpen) return;
    if (sessionCount === 0 && hasResumable === true) triggerTip('resume');
  }, [isFirstRun, tourOpen, sessionCount, hasResumable]);
  useEffect(() => {
    if (isFirstRun !== false) return;
    if (bumpCounter('launches') === 3 && getCapabilities().buddy) triggerTip('floater'); // R4-1: the tip is about the buddy, so it asks `buddy`
  }, [isFirstRun]);
  useEffect(() => {
    if (!settingsOpen || tourOpen) return;
    const done = guideDoneAt();
    if (done !== null && Date.now() - done >= 24 * 60 * 60 * 1000) triggerTip('themes');
  }, [settingsOpen, tourOpen]);

  // A tip waits while the assistant is answering (GuideTipHost). One boolean
  // through a cached selector — NOT useChatState: that subscribed this root
  // component to the whole session, so every streamed word re-rendered the
  // entire shell (2026-09-16 A1).
  const guideThinking = useSessionIsThinking(sessionId ?? '');
  const guideBusy = !!sessionId && guideThinking;
  const exitTour = useCallback((_done?: boolean, stay?: boolean) => {
    markGuideDone();
    setTourOpen(false);
    lastGuideScreen.current = null;
    // Skip/Done leave the person on the welcome screen or their session — never inside a page the
    // tour opened. Escape (`stay`) closes only the bubble, like any popup: the screen under it stays.
    // WHY (backup-warning-1): Escape used to close that screen and leave the tour floating.
    if (!stay) { closeSettings(); guardProjectEditor(() => dispatchArtifact({ type: 'PROJECT_VIEW_CLOSED' })); }
    if (!stay) { dispatchArtifact({ type: 'PAGE_VIEW_CLOSED' }); requestGuideReset(); }
  }, []);

  return { openGuideScreen, guideBusy, exitTour };
}
