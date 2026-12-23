// Folders past chats have run in that are not on the project lists yet, newest first.
import { useEffect, useState } from 'react';
import type { PastSession } from '../../../shared/types';
import { NO_FOLDER_DIR_NAME } from '../../../shared/no-folder';
import { getCapabilities } from '../../platform';

const MAX_SHOWN = 20;
const key = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

export function useWorkedFolders(): Array<{ path: string; name: string }> {
  const [folders, setFolders] = useState<Array<{ path: string; name: string }>>([]);
  useEffect(() => {
    // The list is only drawn where a folder can be picked: a phone need not ask for every past chat.
    if (!getCapabilities().pickHostFiles) return;
    let alive = true;
    void (async () => {
      try {
        const [chats, listed] = await Promise.all([window.claude.session.browse(), window.claude.folders.list()]);
        const seen = new Set((listed as Array<{ path: string }>).map((f) => key(f.path)));
        const found: Array<{ path: string; name: string }> = [];
        for (const c of [...(chats as PastSession[])].sort((a, b) => b.lastModified - a.lastModified)) {
          // missingProject covers a folder that was deleted or lives on another device.
          if (!c.projectPath || c.missingProject || seen.has(key(c.projectPath))) continue;
          seen.add(key(c.projectPath));
          const name = c.projectPath.split(/[\\/]/).filter(Boolean).pop();
          // "No folder" is the app's own empty folder, not one of the person's.
          if (name && name !== NO_FOLDER_DIR_NAME) found.push({ path: c.projectPath, name });
          if (found.length === MAX_SHOWN) break;
        }
        if (alive) setFolders(found);
      } catch { /* benign: only a shortcut; picking a folder still works */ }
    })();
    return () => { alive = false; };
  }, []);
  return folders;
}
