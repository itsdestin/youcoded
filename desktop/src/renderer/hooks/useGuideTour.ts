import { useAppPlaces } from './useAppPlaces';
import { guardProjectEditor } from '../components/artifact-views/dirty-editor-guard';
import React, { useEffect, useRef, useCallback } from 'react';
import { useSessionIsThinking } from '../state/chat-context';
import { getCapabilities } from '../platform';
import { findGuideAnchor } from '../components/guide/GuideRing';
import { requestGuideReset } from '../components/guide/guide-events';
import { bumpCounter, guideDoneAt, markGuideDone } from '../components/guide/guide-state';
import { triggerTip, retractTip } from '../components/guide/tips';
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
  // What the tour opens over the chat; unsaved project edits ask first. The drawer's dialogs are told to close too.
  const closeTourScreens = useCallback(() => {
    closeSettings();
    guardProjectEditor(() => dispatchArtifact({ type: 'PROJECT_VIEW_CLOSED' }));
    dispatchArtifact({ type: 'PAGE_VIEW_CLOSED' });
    requestGuideReset();
  }, [closeSettings, dispatchArtifact]);
  // Each stop starts from the chat.
  const closeAllScreens = useCallback(() => {
    closeTourScreens();
    setResumeRequested(false);
    setActiveView('chat');
  }, [closeTourScreens, setResumeRequested, setActiveView]);
  // The tour names screens (guide-stops.ts); only App can open them.
  const lastGuideScreen = useRef<GuideScreen | null>(null);
  const openGuideScreen = useCallback((screen: GuideScreen) => {
    // Same screen: keep it open.
    const previous = lastGuideScreen.current;
    lastGuideScreen.current = screen;
    if (previous === screen) return;
    switch (screen) {
      case 'welcome': closeAllScreens(); break;
      case 'welcome-form': closeAllScreens(); if (sessionCount === 0 && !welcomeFormOpen) openWelcomeForm(); break;
      case 'projects': closeAllScreens(); dispatchArtifact({ type: 'PROJECT_VIEW_OPENED' }); break;
      case 'settings:cloud': closeAllScreens(); setProvidersAutoOpen(true); setSettingsOpen(true); break;
      // These open from a drawer row, pressed once the drawer is in.
      case 'settings:appearance':
      case 'settings:help': {
        closeAllScreens(); setSettingsOpen(true);
        const row = screen === 'settings:help' ? 'help' : 'appearance';
        setTimeout(() => findGuideAnchor(row)?.querySelector('button')?.click(), 350);
        break;
      }
    }
  }, [sessionCount, welcomeFormOpen, openWelcomeForm, closeAllScreens]);
  // Tips App raises (resume, buddy on third launch, themes); triggerTip refuses the unearned.
  useEffect(() => {
    if (isFirstRun !== false || tourOpen) return;
    if (sessionCount === 0 && hasResumable === true) triggerTip('resume');
    // Once a chat is open, the past session the tip is about may be that very one.
    else if (sessionCount > 0) retractTip('resume');
  }, [isFirstRun, tourOpen, sessionCount, hasResumable]);
  useEffect(() => {
    if (isFirstRun !== false) return;
    if (bumpCounter('launches') === 3 && getCapabilities().buddy) triggerTip('floater');  // the tip is about the buddy
  }, [isFirstRun]);
  useEffect(() => {
    if (!settingsOpen || tourOpen) return;
    const done = guideDoneAt();
    if (done !== null && Date.now() - done >= 24 * 60 * 60 * 1000) triggerTip('themes');
  }, [settingsOpen, tourOpen]);

  // One boolean, so streaming does not redraw the shell.
  const guideThinking = useSessionIsThinking(sessionId ?? '');
  const guideBusy = !!sessionId && guideThinking;
  const exitTour = useCallback((_done?: boolean, stay?: boolean) => {
    markGuideDone();
    setTourOpen(false);
    lastGuideScreen.current = null;
    // Skip/Done never leave a tour screen open; Escape (`stay`) closes only the bubble.
    if (!stay) closeTourScreens();
  }, [closeTourScreens, setTourOpen]);

  return { openGuideScreen, guideBusy, exitTour };
}
