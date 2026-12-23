// The remote shim's `window.claude.pageShare`: the same shape as preload's, over the shim's WebSocket
// (pages sharing task 16). Kept apart from remote-shim.ts, which is at its size budget.
// Nothing here decides anything: the computer (or the phone's own backend) answers every call, and takes the
// caller from the connection, so a phone can never name another caller's handle.
import type { PageShareBridge } from '../shared/page-share-types';

type Invoke = (type: string, payload?: any) => Promise<any>;
type Listen = (channel: string, cb: (...args: any[]) => void) => (...args: any[]) => void;
type Unlisten = (channel: string, cb: (...args: any[]) => void) => void;

export function createRemotePageShareBridge(invoke: Invoke, addListener: Listen, removeListener: Unlisten): PageShareBridge {
  return {
    prepare: (pageId) => invoke('pageshare:prepare', { pageId }),
    discard: (prepId) => invoke('pageshare:discard', { prepId }),
    publish: (prepId, who, includeEntries) => invoke('pageshare:publish', { prepId, who, includeEntries }),
    packageBytes: (prepId) => invoke('pageshare:package-bytes', { prepId }),
    saveFile: (prepId, includeEntries) => invoke('pageshare:save-file', { prepId, includeEntries }),
    chooseFile: () => invoke('pageshare:choose-file'),
    upload: (base64) => invoke('pageshare:upload', { base64 }),
    inspect: (source) => invoke('pageshare:inspect', { source }),
    add: (inspectId, mode, opts) => invoke('pageshare:add', { inspectId, mode, ...opts }),
    updates: () => invoke('pageshare:updates'),
    state: (pageId) => invoke('pageshare:state', { pageId }),
    listing: (pageId) => invoke('pageshare:listing', { pageId }),
    browse: () => invoke('pageshare:browse'),
    updateApply: (pageId, choice, contentId) => invoke('pageshare:update-apply', { pageId, choice, contentId }),
    keepChanges: (pageId, action) => invoke('pageshare:keep-changes', { pageId, action }),
    notes: (pageId) => invoke('pageshare:notes', { pageId }),
    answerNotes: (pageId, allow, hash) => invoke('pageshare:answer-notes', { pageId, allow, hash }),
    onUpdateChanged: (cb) => {
      const handler = addListener('pageshare:update-changed', (list: any) => cb(list));
      return () => removeListener('pageshare:update-changed', handler);
    },
  };
}
