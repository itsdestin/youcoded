// The models on their way to this computer, for the model list: a model someone just chose to download must
// not be absent from the list they are sent to (it read as "you have no models").
import { useEffect, useState } from 'react';
import type { DownloadProgress, InstalledLocalModel } from '../../../shared/model-manager-types';
import { displayName } from '../LocalModelRow';

export interface DownloadingModel { id: string; name: string; percent: number }

const percentOf = (p: DownloadProgress) => (p.totalBytes > 0 ? Math.floor((p.receivedBytes / p.totalBytes) * 100) : 0);

export function useDownloadingModels(active: boolean): DownloadingModel[] {
  const [rows, setRows] = useState<Array<DownloadingModel & { downloadId: string }>>([]);
  const [ended, setEnded] = useState(0);
  useEffect(() => {
    if (!active) return;
    let alive = true;
    Promise.resolve(window.claude?.models?.installed?.())
      .then((list: InstalledLocalModel[] | undefined) => {
        if (!alive || !Array.isArray(list)) return;
        setRows(list.flatMap((m) => (m.status === 'unfinished' && m.download
          ? [{ id: m.id, name: displayName(m), percent: percentOf(m.download), downloadId: m.download.downloadId }] : [])));
      })
      .catch(() => { /* benign: the list then shows what it showed before; Settings still has the download */ });
    return () => { alive = false; };
  }, [active, ended]);

  // Listens only while there is a download to follow (a new one is started from Settings, with this list closed).
  const following = active && rows.length > 0;
  useEffect(() => {
    if (!following) return;
    const off = window.claude?.models?.onDownloadProgress?.((p: DownloadProgress) => {
      if (p.state !== 'downloading' && p.state !== 'verifying') { setEnded((n) => n + 1); return; }
      setRows((prev) => prev.map((r) => (r.downloadId === p.downloadId ? { ...r, percent: percentOf(p) } : r)));
    });
    return () => { off?.(); };
  }, [following]);
  return active ? rows : [];
}
