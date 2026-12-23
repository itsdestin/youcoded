import { useEffect } from 'react';
import { guardDirtyEditor } from '../components/artifact-views/dirty-editor-guard';
import type { ChatsearchProvider } from '../../shared/chatsearch-refs';

/**
* Cards deep in chat ask for a preview by window event. Lives in ChatView because the drawer
* is unmounted until opened. guardDirtyEditor: never discard an unsaved edit.
*
* Gated on `sessionActive`: one ChatView is mounted per tab and the event names no session,
* so ungated every tab's drawer opens. Do not key it on `visible`, which is false in
* terminal view, where a Preview click must still land.
*/
export function useSessionPreviewListener(sessionId: string, sessionActive: boolean, dispatch: (a: any) => void): void {
  useEffect(() => {
    if (!sessionActive) return;
    const onPreview = (e: Event) => {
      const d = (e as CustomEvent).detail as { provider: ChatsearchProvider; id: string; title: string };
      if (!d?.id) return;
      guardDirtyEditor(() => {
        dispatch({ type: 'SESSION_REFERENCED', sessionId, ref: { ...d, lastActive: new Date().toISOString() } });
        dispatch({ type: 'SESSION_PREVIEW_SET', sessionId, provider: d.provider, id: d.id, title: d.title });
      });
    };
    window.addEventListener('youcoded:preview-session', onPreview);
    return () => window.removeEventListener('youcoded:preview-session', onPreview);
  }, [sessionId, sessionActive, dispatch]);
}
