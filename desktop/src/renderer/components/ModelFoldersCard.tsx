// Settings → Local models → "Model folders": the app's own folder, user-added
// ones, and where downloads go. It only changes the LIST; no model is copied,
// moved or deleted (engine/model-folders.ts). A phone sees rows but no buttons:
// the host refuses those writes.
import React, { useCallback, useEffect, useState } from 'react';
import { Button, CARD_LEVEL_1, CARD_LEVEL_2, Callout, ErrorState, Pill, SectionLabel, Select } from './ui';
import type { ModelFolderInfo } from '../../shared/model-manager-types';
import { plainMessage } from '../utils/ipc-error';
import { getPlatform, isAndroid, isRemoteMode } from '../platform';

// Several parts of the screen read the folder list; a change tells the others.
const listeners = new Set<() => void>();
export function onModelFoldersChanged(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
function notifyModelFoldersChanged(): void { for (const l of [...listeners]) l(); }

/** Only the computer's own window can change the list. */
function canEditModelFolders(): boolean {
  return !isAndroid() && !isRemoteMode() && getPlatform() !== 'browser';
}

// One shared request for everything on screen (every ask scans the drives).
// Forgotten when the last user unmounts, so reopening asks again.
let sharedFolders: ModelFolderInfo[] | null = null;
let folderRequest: Promise<void> | null = null;
const folderSubscribers = new Set<(f: ModelFolderInfo[]) => void>();
const folderSignature = (f: ModelFolderInfo[] | null) => (f ?? []).map((x) => `${x.path}|${x.connected}|${x.modelCount}`).join('\n');

function publishFolders(next: ModelFolderInfo[]): void {
  const changed = sharedFolders !== null && folderSignature(sharedFolders) !== folderSignature(next);
  sharedFolders = next;
  for (const sub of [...folderSubscribers]) sub(next);
  // A drive plugged in or pulled changes what is installed too.
  if (changed) notifyModelFoldersChanged();
}
/** `probe` is the cheap re-check (scans only if a root changed). */
function requestFolders(probe: boolean): Promise<void> {
  if (!folderRequest) {
    folderRequest = window.claude.models.folders(probe).then(publishFolders).finally(() => { folderRequest = null; });
  }
  return folderRequest;
}

function useModelFolders() {
  const [folders, setFolders] = useState<ModelFolderInfo[] | null>(sharedFolders);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { await requestFolders(false); setError(null); }
    catch (e) { setError(plainMessage(e, 'The folder list did not come back.')); }
  }, []);
  useEffect(() => {
    folderSubscribers.add(setFolders);
    // A sibling already holds the list (or is fetching it): share it instead of asking again.
    if (sharedFolders) setFolders(sharedFolders); else void load();
    return () => {
      folderSubscribers.delete(setFolders);
      if (folderSubscribers.size === 0) sharedFolders = null;
    };
  }, [load]);
  // For callers that already hold a fresh list (add/remove return it).
  const publish = useCallback((next: ModelFolderInfo[]) => publishFolders(next), []);
  return { folders, error, reload: load, setFolders: publish };
}

const FOLDER_PROBE_MS = 4000;

const countWords = (n: number) => `${n} ${n === 1 ? 'model' : 'models'}`;

function FolderRow({ f, canEdit, busy, onRemove }: { f: ModelFolderInfo; canEdit: boolean; busy: boolean; onRemove: () => void }) {
  return (
    <div className={`${CARD_LEVEL_2} px-3 py-2 flex items-center gap-3`} data-testid="model-folder-row">
      <div className="min-w-0 flex-1">
        <p className="text-xs text-fg font-medium flex items-center gap-1.5">
          <span className="truncate">{f.name}</span>
          {f.isDownloadTarget && <Pill tone="info">Downloads go here</Pill>}
          {!f.connected && <Pill tone="warning" dot>Not connected</Pill>}
        </p>
        <p className="text-3xs text-fg-muted truncate">{f.path} · {countWords(f.modelCount)}</p>
        {/* One plain line when the last look at this folder was cut short or skipped models (never silent). */}
        {f.note && <p className="text-3xs text-fg-muted" data-testid="model-folder-note">{f.note}</p>}
      </div>
      {/* Remove only stops LISTING the folder, so no confirmation. Never the app's own. */}
      {canEdit && !f.builtIn && (
        <Button variant="secondary" size="sm" className="shrink-0" onClick={onRemove} disabled={busy}
          aria-label={`Remove ${f.name} from the list`}>Remove</Button>
      )}
    </div>
  );
}

export function ModelFoldersCard() {
  const { folders, error: loadError, reload, setFolders } = useModelFolders();
  const canEdit = canEditModelFolders();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [retry, setRetry] = useState<(() => void) | null>(null);

  // Probe every few seconds so a plugged or pulled drive shows up; paused while hidden.
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.hidden) return;
      requestFolders(true).catch(() => {}); // benign: a failed check just means the list stays as it was until the next one
    }, FOLDER_PROBE_MS);
    // The list is first drawn from cache and refreshed behind: one early check picks that up.
    const early = setTimeout(() => { if (!document.hidden) requestFolders(true).catch(() => {}); }, 1200); // benign: a failed check leaves the list as drawn
    return () => { clearInterval(timer); clearTimeout(early); };
  }, []);

  const run = useCallback(async (fn: () => Promise<ModelFolderInfo[] | null>, fallback: string) => {
    setBusy(true);
    setActionError(null);
    try {
      const next = await fn();
      if (next) setFolders(next);
      setRetry(null);
      notifyModelFoldersChanged();
    } catch (e) {
      // Main's words name the folder and reason.
      setActionError(plainMessage(e, fallback));
      setRetry(() => () => { void run(fn, fallback); });
    } finally { setBusy(false); }
  }, [setFolders]);

  const add = () => run(async () => {
    const dir = await window.claude.dialog.openFolder();
    return dir ? window.claude.models.addFolder(dir) : null;   // cancelled = nothing happens
  }, 'The folder could not be added.');

  if (!folders && !loadError) return null;
  const list = folders ?? [];
  const target = list.find((f) => f.isDownloadTarget);

  return (
    <div className={`${CARD_LEVEL_1} px-3 py-2.5`} data-testid="model-folders-card">
      <p className="text-xs text-fg font-medium mb-2.5">Model folders</p>
      {loadError && !folders && (
        <ErrorState mode="recoverable" variant="inline" message={loadError} onRetry={() => void reload()} />
      )}
      <div className="space-y-1.5">
        {list.map((f) => (
          <FolderRow key={f.path} f={f} canEdit={canEdit} busy={busy}
            onRemove={() => void run(() => window.claude.models.removeFolder(f.path), 'The folder could not be removed.')} />
        ))}
      </div>
      {canEdit && (
        <>
          <Button variant="secondary" size="sm" className="mt-2.5 w-full" onClick={() => void add()} disabled={busy}>
            Add model folder
          </Button>
          <div className="mt-3 space-y-1.5">
            <SectionLabel>Default download location</SectionLabel>
            <Select size="sm" className="w-full" aria-label="Default download location" disabled={busy}
              value={target?.path ?? list[0]?.path ?? ''}
              options={list.map((f) => ({ value: f.path, label: f.connected ? f.name : `${f.name} (not connected)` }))}
              onChange={(path) => {
                const chosen = list.find((f) => f.path === path);
                void run(() => window.claude.models.setDownloadFolder(chosen && !chosen.builtIn ? chosen.path : null), 'The download location could not be changed.');
              }} />
          </div>
        </>
      )}
      {actionError && (
        <ErrorState mode="recoverable" variant="inline" className="mt-2" message={actionError} onRetry={retry ?? (() => void reload())} />
      )}
    </div>
  );
}

/** Above the Models card: names the download-target drive when it isn't plugged in. */
export function DownloadFolderNotice() {
  const { folders, setFolders } = useModelFolders();
  const [error, setError] = useState<string | null>(null);
  const target = folders?.find((f) => f.isDownloadTarget);
  if (!folders || !target || target.connected) return null;
  const canEdit = canEditModelFolders();
  const others = folders.filter((f) => f.connected);
  return (
    <Callout tone="warning" title={`${target.name} isn't connected`} className="mb-2">
      Downloads can&rsquo;t go there until it is plugged in.
      {canEdit && others.length > 0 && (
        <div className="mt-2 space-y-1.5">
          <SectionLabel>Download to</SectionLabel>
          <Select size="sm" className="w-full" aria-label="Choose another download folder" value="" placeholder="Choose another folder"
            options={others.map((f) => ({ value: f.path, label: f.name }))}
            onChange={(path) => {
              const chosen = others.find((f) => f.path === path);
              setError(null);
              window.claude.models.setDownloadFolder(chosen && !chosen.builtIn ? chosen.path : null)
                .then((next) => { setFolders(next); notifyModelFoldersChanged(); })
                .catch((e: unknown) => setError(plainMessage(e, 'The download location could not be changed.')));
            }} />
        </div>
      )}
      {error && <div className="mt-1.5">{error}</div>}
    </Callout>
  );
}
