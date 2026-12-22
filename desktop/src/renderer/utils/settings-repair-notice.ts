// Says that a damaged saved file was replaced, and where the old one is. Never guesses at a cause.
import { announce } from './announce';
import { isAndroid, isRemoteMode } from '../platform';
import type { DamagedFileNotice } from '../../shared/prefs-types';

// What a person calls each file. Always plural, to fit the sentence below.
const NAMES: Record<string, string> = {
  'config.json': 'Your YouCoded settings',
  'providers.json': 'Your model providers',
  'native-secrets.json': 'Your saved keys',
  '.remote-devices.json': 'Your paired devices',
  'search-providers.json': 'Your web search settings',
  'permissions.json': 'Your saved permission choices',
  'permission-modes.json': "Your chats' permission settings",
  'effort-levels.json': "Your chats' effort settings",
  'context-sizes.json': "Your chats' context size settings",
  'delegated-models.json': 'Your specialist model choices',
  'mcp.json': 'Your connected tools',
  'page-connections.json': "Your pages' connections",
  'preferences.json': 'Your browser settings',
  'youcoded-skills.json': 'Your favorites and quick chips',
  'data.json': "One page's saved entries",
  'installed_plugins.json': 'Your plugin records',
  'known_marketplaces.json': 'Your plugin records',
  'marketplace.json': 'Your plugin records',
  'youcoded-folders.json': 'Your saved folders',
  'youcoded-defaults.json': 'Your new-chat defaults',
  'youcoded-favorites.json': 'Your game preferences',
  'youcoded-remote.json': 'Your remote access settings',
  'youcoded-performance.json': 'Your performance settings',
  'youcoded-appearance.json': 'Your appearance settings',
  'youcoded-model-modes.json': 'Your model settings',
};

export function announceDamagedFile(notice: DamagedFileNotice): void {
  const claude = 'backupPath' in notice;
  const copy = claude ? notice.backupPath : notice.copyPath;
  const name = claude ? 'Your Claude Code settings' : NAMES[notice.file] ?? 'Some saved settings';
  // No button on a phone: the file is on the computer.
  const canShow = !isAndroid() && !isRemoteMode();
  announce(`${name} couldn't be read, so YouCoded reset them. ${claude ? 'Your old settings are' : 'The old version is'} saved in a file.`, {
    untilClosed: true,
    action: canShow ? { label: 'Show file', onClick: () => { void window.claude?.shell?.showItemInFolder?.(copy); } } : undefined,
  });
}
