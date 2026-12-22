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
  // Settings, Projects and an open page: what the tour opens over the chat. A project file with unsaved edits asks first.
  // The drawer's own dialogs keep their open state across the drawer closing, so they are told to close too.
  const closeTourScreens = useCallback(() => {
    closeSettings();
    guardProjectEditor(() => dispatchArtifact({ type: 'PROJECT_VIEW_CLOSED' }));
    dispatchArtifact({ type: 'PAGE_VIEW_CLOSED' });
    requestGuideReset();
  }, [closeSettings, dispatchArtifact]);
  // Everything, back to the chat: how each tour stop starts.
  const closeAllScreens = useCallback(() => {
    closeTourScreens();
    setResumeRequested(false);
    setActiveView('chat');
  }, [closeTourScreens, setResumeRequested, setActiveView]);
  // What each tour stop's screen means in THIS app. The tour names screens
  // (guide-stops.ts); only App knows the state that opens them, so the mapping
  // lives here and reuses the exact setters every button already uses.
  const lastGuideScreen = useRef<GuideScreen | null>(null);
  const openGuideScreen = useCallback((screen: GuideScreen) => {
    // Two stops on the same screen keep it open rather than closing and reopening it.
    const previous = lastGuideScreen.current;
    lastGuideScreen.current = screen;
    if (previous === screen) return;
    switch (screen) {
      case 'welcome': closeAllScreens(); break;
      case 'welcome-form': closeAllScreens(); if (sessionCount === 0 && !welcomeFormOpen) openWelcomeForm(); break;
      case 'projects': closeAllScreens(); dispatchArtifact({ type: 'PROJECT_VIEW_OPENED' }); break;
      case 'settings:cloud': closeAllScreens(); setProvidersAutoOpen(true); setSettingsOpen(true); break;
      // Appearance and Help open from a row in the drawer, so the tour presses the real row once the drawer has slid in.
      case 'settings:appearance':
      case 'settings:help': {
        closeAllScreens(); setSettingsOpen(true);
        const row = screen === 'settings:help' ? 'help' : 'appearance';
        setTimeout(() => findGuideAnchor(row)?.querySelector('button')?.click(), 350);
        break;
      }
    }
  }, [sessionCount, welcomeFormOpen, openWelcomeForm, closeAllScreens]);
  // The tips App owns: Resume with something to pick up and nothing open; the buddy on the third launch; themes, the first
  // Settings visit a day after the tour. triggerTip refuses what is not yet earned.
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

  // A tip waits while a reply is streaming. One boolean, not useChatState, which would redraw the shell on every word.
  const guideThinking = useSessionIsThinking(sessionId ?? '');
  const guideBusy = !!sessionId && guideThinking;
  const exitTour = useCallback((_done?: boolean, stay?: boolean) => {
    markGuideDone();
    setTourOpen(false);
    lastGuideScreen.current = null;
    // Skip/Done leave the person on the welcome screen or their chat, never inside a screen the tour opened. Escape
    // (`stay`) closes only the bubble, like any popup: the screen under it stays.
    if (!stay) closeTourScreens();
  }, [closeTourScreens, setTourOpen]);

  return { openGuideScreen, guideBusy, exitTour };
}
