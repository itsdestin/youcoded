// The rows of the synced-settings table (main/synced-prefs/rows.ts), and which screen code re-reads each when a value arrives from another device.
export const SYNCED_ROWS = [
  'theme', 'themeCycle', 'lookOverrides', 'pagesSeeThrough', 'themeSync', 'showTimestamps', 'showTurnMetadata', 'showDeletedArtifacts', 'contextDisplay',
  'statusbarWidgets', 'closePromptOff', 'showHiddenFiles', 'fileView', 'modelFavorites', 'hiddenMakers',
  'quickChips', 'promptShortcuts', 'starredSkills', 'starredThemes', 'ownLists',
  'voiceWords', 'chatNaming', 'gameFavourites', 'appearOffline', 'defaultModel', 'readAloudSpeed', 'pinnedPages', 'pageChats',
] as const;
export type SyncedRow = (typeof SYNCED_ROWS)[number];
