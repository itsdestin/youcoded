import { useState, useEffect, useCallback } from 'react';
import { OPEN_MARKETPLACE_EVENT } from '../state/raise-notice';
import { OPEN_LIBRARY_EVENT } from '../utils/plugin-off-notice';
import { SPECIALIST_SETTINGS_EVENT } from '../components/SpecialistModelUnavailable';
import { OPEN_ASSISTANTS_EVENT } from '../components/open-assistants';
import { OPEN_REMOTE_ACCESS_EVENT } from '../components/open-remote-access';

export function useAppPlaces() {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [syncAutoOpen, setSyncAutoOpen] = useState(false);
  // Set by a provider error's "Open settings" jump.
  const [providersAutoOpen, setProvidersAutoOpen] = useState(false);
  const [remoteAutoOpen, setRemoteAutoOpen] = useState(false);
  useEffect(() => {
    const open = () => { setRemoteAutoOpen(true); setSettingsOpen(true); };
    window.addEventListener(OPEN_REMOTE_ACCESS_EVENT, open);
    return () => window.removeEventListener(OPEN_REMOTE_ACCESS_EVENT, open);
  }, []);
  // The Assistant settings page a card or panel asked for.
  const [assistantPageAutoOpen, setAssistantPageAutoOpen] = useState<'specialists' | 'assistants' | 'local' | null>(null);

  // "Manage models…" deep in the model picker asks by window event.
  useEffect(() => {
    const open = (e: Event) => {
      // The free choice lives on Local models, not on Cloud providers.
      if ((e as CustomEvent).detail?.page === 'local') setAssistantPageAutoOpen('local'); else setProvidersAutoOpen(true);
      setSettingsOpen(true);
    };
    window.addEventListener('youcoded:open-model-providers', open);
    return () => window.removeEventListener('youcoded:open-model-providers', open);
  }, []);
  // A project's "Sync is turned off" box asks the same way.
  useEffect(() => {
    const open = () => { setSyncAutoOpen(true); setSettingsOpen(true); };
    window.addEventListener('youcoded:open-sync', open);
    return () => window.removeEventListener('youcoded:open-sync', open);
  }, []);
  useEffect(() => {
    // Both flags: App owns the drawer, AssistantSettingsRow the page inside.
    const open = () => { setAssistantPageAutoOpen('specialists'); setSettingsOpen(true); };
    window.addEventListener(SPECIALIST_SETTINGS_EVENT, open);
    return () => window.removeEventListener(SPECIALIST_SETTINGS_EVENT, open);
  }, []);
  useEffect(() => {
    const open = () => { setAssistantPageAutoOpen('assistants'); setSettingsOpen(true); };
    window.addEventListener(OPEN_ASSISTANTS_EVENT, open);
    return () => window.removeEventListener(OPEN_ASSISTANTS_EVENT, open);
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsOpen(false); setSyncAutoOpen(false); setProvidersAutoOpen(false); setAssistantPageAutoOpen(null);
  }, []);

  const [resumeRequested, setResumeRequested] = useState(false);

  // App-scoped destinations, not per session.
  const [activeView, setActiveView] = useState<'chat' | 'terminal' | 'marketplace' | 'library'>('chat');
  // Preferred type chip from an older entry point; cleared once read.
  const [marketplaceInitialType, setMarketplaceInitialType] = useState<'plugin' | 'theme' | undefined>(undefined);
  // A plugin badge's target page; cleared once shown.
  const [marketplaceInitialDetailId, setMarketplaceInitialDetailId] = useState<string | undefined>(undefined);

  // `installed` goes to the Library.
  const openMarketplace = useCallback((tab?: 'installed' | 'skills' | 'themes') => {
    if (tab === 'installed') {
      setActiveView('library');
      return;
    }
    if (tab === 'skills') setMarketplaceInitialType('plugin');
    else if (tab === 'themes') setMarketplaceInitialType('theme');
    else setMarketplaceInitialType(undefined);
    setActiveView('marketplace');
  }, []);

  // From a skill card's plugin badge.
  const openMarketplaceDetail = useCallback((pluginId: string) => {
    setMarketplaceInitialType(undefined);
    setMarketplaceInitialDetailId(pluginId);
    setActiveView('marketplace');
  }, []);

  // A notice's "Browse skills" asks by event.
  useEffect(() => {
    const open = () => openMarketplace('skills');
    window.addEventListener(OPEN_MARKETPLACE_EVENT, open);
    return () => window.removeEventListener(OPEN_MARKETPLACE_EVENT, open);
  }, [openMarketplace]);

  // Stable: MarketplaceScreen's effect depends on it.
  const clearMarketplaceInitialDetail = useCallback(
    () => setMarketplaceInitialDetailId(undefined),
    [],
  );

  // The plugin off-switch toast's "Show".
  useEffect(() => {
    const open = () => setActiveView('library');
    window.addEventListener(OPEN_LIBRARY_EVENT, open);
    return () => window.removeEventListener(OPEN_LIBRARY_EVENT, open);
  }, []);

  return {
    settingsOpen, setSettingsOpen, closeSettings, syncAutoOpen, setSyncAutoOpen, remoteAutoOpen, setRemoteAutoOpen, providersAutoOpen, setProvidersAutoOpen,
    assistantPageAutoOpen, setAssistantPageAutoOpen, resumeRequested, setResumeRequested, activeView, setActiveView, marketplaceInitialType,
    setMarketplaceInitialType, marketplaceInitialDetailId, setMarketplaceInitialDetailId, openMarketplace,
    openMarketplaceDetail, clearMarketplaceInitialDetail,
  };
}
