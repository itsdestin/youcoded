// Office start-up, called once from main.ts after the theme protocol.
import os from 'os';
import path from 'path';
import { registerOfficeProtocol, officeEditorSettings, officeThemeFonts } from './office-protocol';
import { registerOfficeIpc } from './office-ipc';
import { registerOfficeComments } from './office-comments';
import { officeAvailable, officeRoot } from './office-root';
import { getOfficeSessions, initOfficeSessionsSafely } from './office-session-registry';
import { officeIpc } from '../ipc/office';

interface PathApp { getPath(name: 'userData' | 'documents'): string }

export async function startOffice(app: PathApp): Promise<void> {
  // A failed mkdtemp must disable Office, not abort startup.
  const userData = app.getPath('userData');
  const sessions = await initOfficeSessionsSafely();
  if (sessions) registerOfficeProtocol({ root: officeRoot(), sessions, fonts: officeThemeFonts(userData, path.join(os.homedir(), '.claude')), editorSettings: officeEditorSettings(userData) });
  // Registered even without sessions, so the renderer gets "unavailable" rather than no handler.
  registerOfficeIpc(officeIpc, { getSessions: getOfficeSessions, available: () => officeAvailable(), root: officeRoot(), userData, documents: app.getPath('documents'), pruneVersionsAfterMs: 30_000 });
  registerOfficeComments(officeIpc); // comments on an open document go through its editor (office-comments.ts)
}
