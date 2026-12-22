// Which screen is over the chat: Settings (and the section it opens on), the Resume list, the Marketplace or Library.
import { useState, useEffect, useCallback } from 'react';
import { OPEN_MARKETPLACE_EVENT } from '../state/raise-notice';
import { OPEN_LIBRARY_EVENT } from '../utils/plugin-off-notice';
import { SPECIALIST_SETTINGS_EVENT } from '../components/SpecialistModelUnavailable';

export function useAppPlaces() {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [syncAutoOpen, setSyncAutoOpen] = useState(false);
  // Deep-link flag for the Model Providers popup — set by a provider-error
  // bubble's "Open settings" jump so Settings opens straight to that section.
  const [providersAutoOpen, setProvidersAutoOpen] = useState(false);
  const [specialistsAutoOpen, setSpecialistsAutoOpen] = useState(false);

  // "Manage models…" in the model picker, deep under the header and the Resume browser: a window event, not a prop.
  useEffect(() => {
    const open = () => { setProvidersAutoOpen(true); setSettingsOpen(true); };
    window.addEventListener('youcoded:open-model-providers', open);
    return () => window.removeEventListener('youcoded:open-model-providers', open);
  }, []);
  useEffect(() => {
    // WHY the destination is owned here: App owns the outer Settings drawer;
    // AssistantSettingsRow owns the page inside it, so both flags must move.
    const open = () => { setSpecialistsAutoOpen(true); setSettingsOpen(true); };
    window.addEventListener(SPECIALIST_SETTINGS_EVENT, open);
    return () => window.removeEventListener(SPECIALIST_SETTINGS_EVENT, open);
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsOpen(false); setSyncAutoOpen(false); setProvidersAutoOpen(false); setSpecialistsAutoOpen(false);
  }, []);

  // The Resume list ("Past conversations").
  const [resumeRequested, setResumeRequested] = useState(false);

  // App-scoped marketplace destinations (NOT per-session). The full-screen
  // marketplace + library replaced the legacy three-tab modal entirely.
  const [activeView, setActiveView] = useState<'chat' | 'terminal' | 'marketplace' | 'library'>('chat');
  // Preferred type chip when the marketplace is opened from a legacy entry
  // point (e.g. SettingsPanel theme picker). Cleared after the screen reads it.
  const [marketplaceInitialType, setMarketplaceInitialType] = useState<'plugin' | 'theme' | undefined>(undefined);
  // A plugin badge in the command drawer opens the marketplace on that plugin's page; the screen clears it once shown.
  const [marketplaceInitialDetailId, setMarketplaceInitialDetailId] = useState<string | undefined>(undefined);

  // `installed` goes to the Library. No tab opens the discovery page unfiltered.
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

  // Navigate to the marketplace AND open a specific plugin's detail
  // overlay. Called from the plugin-name badge on skill cards.
  const openMarketplaceDetail = useCallback((pluginId: string) => {
    setMarketplaceInitialType(undefined);
    setMarketplaceInitialDetailId(pluginId);
    setActiveView('marketplace');
  }, []);

  // A notice's "Browse skills" button (state/raise-notice.ts) has no prop path here, so it asks by event.
  useEffect(() => {
    const open = () => openMarketplace('skills');
    window.addEventListener(OPEN_MARKETPLACE_EVENT, open);
    return () => window.removeEventListener(OPEN_MARKETPLACE_EVENT, open);
  }, [openMarketplace]);

  // WHY stable: MarketplaceScreen's effect depends on it, and a new one each render set state during render.
  const clearMarketplaceInitialDetail = useCallback(
    () => setMarketplaceInitialDetailId(undefined),
    [],
  );

  // Plugin off-switch: the toast's "Show" button asks for Your library.
  useEffect(() => {
    const open = () => setActiveView('library');
    window.addEventListener(OPEN_LIBRARY_EVENT, open);
    return () => window.removeEventListener(OPEN_LIBRARY_EVENT, open);
  }, []);

  return {
    settingsOpen, setSettingsOpen, closeSettings, syncAutoOpen, setSyncAutoOpen, providersAutoOpen, setProvidersAutoOpen,
    specialistsAutoOpen, setSpecialistsAutoOpen, resumeRequested, setResumeRequested, activeView, setActiveView, marketplaceInitialType,
    setMarketplaceInitialType, marketplaceInitialDetailId, setMarketplaceInitialDetailId, openMarketplace,
    openMarketplaceDetail, clearMarketplaceInitialDetail,
  };
}
